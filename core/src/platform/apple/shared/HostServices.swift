// FreePlayer shell — host implementations for the C++ core's platform seams.
//
// The core owns the *semantics* of loudness measurement, LRC decoding, cover
// normalisation and HTTP policy; this file supplies the platform *mechanisms*
// through the fp_host_services table in fp/core.h:
//   • fp_decoder      — AVFoundation decoding to interleaved float32 PCM (loudness);
//   • fp_text_decoder — CoreFoundation encoding chain for .lrc files;
//   • fp_image_codec  — ImageIO validation + JPEG re-encode for plugin covers;
//   • fp_http_client  — URLSession transport (SSRF policy stays in the core).
//
// Every entry point is a plain C function so the core can call it without a
// C++ ABI; the state objects are kept alive by CoreClient.hostBoxes.

import AVFoundation
import CoreMedia
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers
import FPCore

// ── PCM decoder (AVFoundation) ───────────────────────────────────────────────

/// One decoding session. AVAssetReaderTrackOutput is configured for
/// interleaved float32 at the source sample rate: the core's BS.1770 gating
/// depends on native-rate samples, so requesting a different rate would change
/// every measurement.
final class AVDecoderBox {
    var reader: AVAssetReader?
    var output: AVAssetReaderTrackOutput?
    var channels: Int = 0
    var finished = false
    /// Bytes decoded from the current sample buffer but not yet handed over.
    var pending = Data()
    var pendingOffset = 0
}

func fpDecodeOpen(_ user: UnsafeMutableRawPointer?, _ path: UnsafePointer<CChar>?,
                        _ rate: UnsafeMutablePointer<UInt32>?,
                        _ channels: UnsafeMutablePointer<UInt16>?,
                        _ duration: UnsafeMutablePointer<Double>?) -> Int32 {
    guard let user, let path else { return 0 }
    let box = Unmanaged<AVDecoderBox>.fromOpaque(user).takeUnretainedValue()
    let audioPath = String(cString: path)
    let asset = AVURLAsset(url: URL(fileURLWithPath: audioPath))
    guard let track = asset.tracks(withMediaType: .audio).first else { return 0 }

    var sampleRate: Double = 0
    var channelCount: Int = 0
    if let description = track.formatDescriptions.first as! CMAudioFormatDescription?,
       let stream = CMAudioFormatDescriptionGetStreamBasicDescription(description) {
        sampleRate = stream.pointee.mSampleRate
        channelCount = Int(stream.pointee.mChannelsPerFrame)
    }
    if sampleRate <= 0 || channelCount <= 0 {
        sampleRate = track.naturalTimeScale > 0 ? Double(track.naturalTimeScale) : 44100
        channelCount = 2
    }

    guard let reader = try? AVAssetReader(asset: asset) else { return 0 }
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsNonInterleaved: false,
        AVLinearPCMIsBigEndianKey: false,
    ]
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { return 0 }
    reader.add(output)
    guard reader.startReading() else { return 0 }

    box.reader = reader
    box.output = output
    box.channels = channelCount
    box.finished = false
    box.pending = Data()
    box.pendingOffset = 0
    rate?.pointee = UInt32(sampleRate)
    channels?.pointee = UInt16(clamping: channelCount)
    duration?.pointee = CMTimeGetSeconds(asset.duration)
    return 1
}

func fpDecodeRead(_ user: UnsafeMutableRawPointer?, _ interleaved: UnsafeMutablePointer<Float>?,
                        _ maxFrames: UInt32) -> Int {
    guard let user, let interleaved else { return -1 }
    let box = Unmanaged<AVDecoderBox>.fromOpaque(user).takeUnretainedValue()
    guard let reader = box.reader else { return -1 }
    let channels = max(1, box.channels)
    let bytesPerFrame = channels * MemoryLayout<Float>.size
    let wanted = Int(maxFrames) * bytesPerFrame

    while box.pending.count - box.pendingOffset < wanted && !box.finished {
        if reader.status == .failed || reader.status == .cancelled { return -1 }
        guard let sample = box.output?.copyNextSampleBuffer() else {
            box.finished = true
            break
        }
        guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
        let length = CMBlockBufferGetDataLength(block)
        if length <= 0 { continue }
        var chunk = Data(count: length)
        let copied = chunk.withUnsafeMutableBytes { raw -> OSStatus in
            guard let base = raw.baseAddress else { return -1 }
            return CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: base)
        }
        if copied != noErr { return -1 }
        if box.pendingOffset > 0 {
            box.pending.removeSubrange(0..<box.pendingOffset)
            box.pendingOffset = 0
        }
        box.pending.append(chunk)
    }

    let available = box.pending.count - box.pendingOffset
    let take = min(wanted, available)
    if take <= 0 { return 0 }
    let frames = take / bytesPerFrame
    if frames == 0 { return 0 }
    box.pending.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return }
        memcpy(interleaved, base.advanced(by: box.pendingOffset), frames * bytesPerFrame)
    }
    box.pendingOffset += frames * bytesPerFrame
    return frames
}

func fpDecodeClose(_ user: UnsafeMutableRawPointer?) {
    guard let user else { return }
    let box = Unmanaged<AVDecoderBox>.fromOpaque(user).takeUnretainedValue()
    box.reader?.cancelReading()
    box.reader = nil
    box.output = nil
    box.pending = Data()
    box.pendingOffset = 0
}

// ── Text decoder (CoreFoundation encoding chain) ────────────────────────────

/// The Swift shell tried UTF-8, then GB18030, Shift_JIS, EUC-KR and Big5; an
/// `.lrc` file is tiny, so a wrong guess is cheap. The core has no business
/// carrying encoding tables for five scripts.
func fpTextDecode(_ user: UnsafeMutableRawPointer?, _ bytes: UnsafePointer<CChar>?,
                        _ length: Int, _ out: UnsafeMutablePointer<CChar>?,
                        _ outCap: Int) -> Int {
    guard let bytes, let out, outCap > 0, length > 0 else { return -1 }
    let data = Data(bytes: bytes, count: length)
    let encodings: [String.Encoding] = [
        .utf8,
        String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))),
        .shiftJIS,
        String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.EUC_KR.rawValue))),
        String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.big5.rawValue))),
    ]
    for encoding in encodings {
        guard let text = String(data: data, encoding: encoding) else { continue }
        let utf8 = Array(text.utf8)
        guard utf8.count < outCap else { return -1 }
        utf8.withUnsafeBufferPointer { buffer in
            if let base = buffer.baseAddress { memcpy(out, base, utf8.count) }
        }
        out[utf8.count] = 0
        return utf8.count
    }
    return -1
}

// ── Image codec (ImageIO) ───────────────────────────────────────────────────

/// Validate an image the renderer sent and normalise it to JPEG q0.85 (what
/// `saveCover` did). The accepted container set is the core's policy decision
/// in older builds; keeping it here means the Windows host can swap in WIC
/// without touching the bridge contract.
func fpImageToJpeg(_ user: UnsafeMutableRawPointer?, _ bytes: UnsafePointer<CChar>?,
                         _ length: Int, _ out: UnsafeMutablePointer<CChar>?,
                         _ outCap: Int) -> Int {
    guard let bytes, length > 0 else { return -1 }
    let data = Data(bytes: bytes, count: length)
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let type = CGImageSourceGetType(source),
          let imageType = UTType(type as String) else { return -1 }
    let known = imageType.conforms(to: .jpeg) || imageType.conforms(to: .png)
        || imageType.conforms(to: .webP) || imageType.conforms(to: .heic)
    guard known else { return -1 }

    var jpeg = data
    if !imageType.conforms(to: .jpeg) {
        guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return -1 }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, UTType.jpeg.identifier as CFString, 1, nil) else { return -1 }
        CGImageDestinationAddImage(destination, image,
                                   [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return -1 }
        jpeg = output as Data
    }

    let required = jpeg.count
    if out == nil || outCap == 0 { return required }
    if required > outCap { return required }  // caller grows the buffer and retries
    jpeg.withUnsafeBytes { raw in
        if let base = raw.baseAddress { memcpy(out, base, required) }
    }
    return required
}

// ── HTTP transport (URLSession) ────────────────────────────────────────────

/// URLSession follows redirects by default, which would let a public endpoint
/// redirect the request into 127.0.0.1/private space *after* the core's SSRF
/// check. The Swift HttpClient re-validated every hop; the core's transport
/// contract cannot, so the host refuses to follow redirects at all and the core
/// reports the 3xx as an error instead of hiding the hop.
final class HttpRedirectBlocker: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class HttpBox {
    let session: URLSession
    private let redirectBlocker = HttpRedirectBlocker()

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 30
        // Same posture as the old Swift client: no cookie jar, no cache, no
        // credential storage — the request is a read-only metadata fetch.
        configuration.httpCookieAcceptPolicy = .never
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // URLSession's default User-Agent names the app but carries no contact
        // details; MusicBrainz's API asks for both, so identify the project.
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
        configuration.httpAdditionalHeaders = [
            "User-Agent": "FreePlayer/\(version) (https://github.com/zprolab/freeplayer)",
        ]
        session = URLSession(configuration: configuration, delegate: redirectBlocker,
                             delegateQueue: nil)
    }
}

private let httpDoneTrampoline: @convention(c) (
    UnsafeMutableRawPointer?, Int32, Int32, UnsafePointer<CChar>?, Int, UnsafePointer<CChar>?
) -> Void = { ctx, ok, status, body, bodyLen, error in
    guard let ctx else { return }
    let box = Unmanaged<HttpCallBox>.fromOpaque(ctx).takeUnretainedValue()
    box.finish(ok: ok != 0, status: Int(status), body: body, bodyLen: bodyLen, error: error)
}

private final class HttpCallBox {
    let done: fp_http_done?
    let doneContext: UnsafeMutableRawPointer?
    private var completed = false
    private let lock = NSLock()

    init(done: fp_http_done?, context: UnsafeMutableRawPointer?) {
        self.done = done
        self.doneContext = context
    }

    func finish(ok: Bool, status: Int, body: UnsafePointer<CChar>?, bodyLen: Int,
                error: UnsafePointer<CChar>?) {
        lock.lock()
        if completed { lock.unlock(); return }
        completed = true
        lock.unlock()
        done?(doneContext, ok ? 1 : 0, Int32(status), body, bodyLen, error)
    }
}

func fpHttpGet(_ user: UnsafeMutableRawPointer?, _ url: UnsafePointer<CChar>?,
                     _ done: fp_http_done?, _ context: UnsafeMutableRawPointer?) {
    guard let user, let url else {
        done?(context, 0, 0, nil, 0, "invalid request")
        return
    }
    let box = Unmanaged<HttpBox>.fromOpaque(user).takeUnretainedValue()
    let requestURL = String(cString: url)
    guard let parsed = URL(string: requestURL) else {
        done?(context, 0, 0, nil, 0, "invalid url")
        return
    }
    let call = HttpCallBox(done: done, context: context)
    let callPointer = Unmanaged.passRetained(call).toOpaque()
    let task = box.session.dataTask(with: parsed) { data, response, error in
        defer { Unmanaged<HttpCallBox>.fromOpaque(callPointer).release() }
        if let error {
            error.localizedDescription.withCString { message in
                httpDoneTrampoline(callPointer, 0, 0, nil, 0, message)
            }
            return
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let payload = data ?? Data()
        let ok = (200...299).contains(status)
        payload.withUnsafeBytes { raw in
            let base = raw.baseAddress?.assumingMemoryBound(to: CChar.self)
            httpDoneTrampoline(callPointer, ok ? 1 : 0, Int32(status), base, payload.count, nil)
        }
    }
    task.resume()
}
