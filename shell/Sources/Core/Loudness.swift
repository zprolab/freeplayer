// FreePlayer shell — per-track loudness measurement (dynamic volume).
//
// Why measure instead of trusting tags: ReplayGain tags are optional, and this
// app only parses them from MP3/FLAC. A library of M4A/AAC/OGG files therefore
// has no gain information at all. The shell decodes each file with AVFoundation
// and measures BS.1770 integrated loudness once, storing it on the track row;
// the renderer then computes `target − measured` (plus peak limiting) for every
// play. Nothing is re-measured unless the file's bytes change.
//
// Decoding is the expensive half: measurement runs on a dedicated serial queue
// at utility QoS so imports and playback are unaffected, and a second sweep
// request waits instead of decoding the same file twice.
//
// Known coverage limits, deliberately explicit:
//   * Containers AVFoundation cannot decode (OGG Vorbis/Opus on most macOS
//     versions) fail with `loudness_failed = 1` and keep their ReplayGain tag.
//   * Analysis is capped at one hour per file; a longer file is measured over
//     its first hour, which is indistinguishable for music.

import AVFoundation

enum Loudness {

    struct Measurement {
        let lufs: Double
        let peak: Double
    }

    /// Longest stretch of audio measured per file, in seconds.
    private static let maxAnalysisSeconds = 3600.0

    /// Decode `path` and return its integrated loudness and sample peak.
    /// Synchronous and blocking: callers run it off the main thread.
    static func measure(atPath path: String) -> Measurement? {
        guard !path.isEmpty, FileManager.default.fileExists(atPath: path) else { return nil }
        let asset = AVURLAsset(url: URL(fileURLWithPath: path))
        guard let track = asset.tracks(withMediaType: .audio).first else { return nil }

        var sampleRate = 0.0
        var channelCount = 0
        // AVFoundation types this array as [Any], but every element is a
        // CMFormatDescription; the force cast (rather than `as?`, which the
        // compiler rejects for a CF type) is the documented contract.
        if let format = track.formatDescriptions.first {
            let description = format as! CMFormatDescription
            if let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee {
                sampleRate = asbd.mSampleRate
                channelCount = Int(asbd.mChannelsPerFrame)
            }
        }
        guard sampleRate > 0, channelCount > 0 else { return nil }

        guard let reader = try? AVAssetReader(asset: asset) else { return nil }
        // Full-bandwidth float PCM, interleaved, at the source rate: no resample
        // (the K-weighting coefficients follow the real rate) and no dither.
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { return nil }
        reader.add(output)

        if asset.duration.isValid, asset.duration.seconds.isFinite,
           asset.duration.seconds > maxAnalysisSeconds {
            reader.timeRange = CMTimeRange(
                start: .zero,
                duration: CMTime(seconds: maxAnalysisSeconds, preferredTimescale: 600))
        }

        guard reader.startReading() else { return nil }
        let meter = LoudnessMeter(sampleRate: sampleRate, channelCount: channelCount)

        while reader.status == .reading {
            guard let sampleBuffer = output.copyNextSampleBuffer() else { break }
            autoreleasepool {
                guard let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
                var lengthAtOffset = 0
                var totalLength = 0
                var rawPointer: UnsafeMutablePointer<Int8>?
                let status = CMBlockBufferGetDataPointer(
                    block,
                    atOffset: 0,
                    lengthAtOffsetOut: &lengthAtOffset,
                    totalLengthOut: &totalLength,
                    dataPointerOut: &rawPointer)
                guard status == kCMBlockBufferNoErr,
                      let pointer = rawPointer,
                      totalLength > 0 else { return }
                let frameCount = totalLength / (MemoryLayout<Float>.size * channelCount)
                guard frameCount > 0 else { return }
                pointer.withMemoryRebound(to: Float.self, capacity: totalLength / MemoryLayout<Float>.size) { samples in
                    meter.process(interleaved: samples, frameCount: frameCount)
                }
            }
            CMSampleBufferInvalidate(sampleBuffer)
        }

        // A failed read means the bytes we measured are not the whole track.
        // Reporting a partial measurement as the track's loudness would make
        // the track play at the wrong level, so fail instead (it keeps its tag).
        guard reader.status != .failed else { return nil }
        guard let lufs = meter.integratedLoudness else { return nil }
        return Measurement(lufs: lufs, peak: meter.peak)
    }
}

/// The background sweep: measure the tracks that have no measurement yet and
/// write the results to the tracks DB.
enum LoudnessAnalyzer {

    /// One sweep at a time. Two renderer loops (settings page, startup) would
    /// otherwise decode the same pending rows in parallel.
    private static let queue = DispatchQueue(label: "com.zprolab.FreePlayer.loudness", qos: .utility)

    /// Measure up to `limit` pending tracks and return the fresh counters plus
    /// the rows that changed, so the renderer can update its in-memory copies
    /// without refetching the library.
    ///
    /// `retryFailed` clears the "decoder rejected it" flags first: an explicit
    /// "Analyze now" is a request to try those files again (a newer macOS may
    /// decode a container an older one could not).
    static func analyzePending(limit: Int, retryFailed: Bool,
                               priorityId: Int64? = nil) -> [String: Any] {
        queue.sync {
            if retryFailed {
                _ = Database.resetLoudnessFailures()
            }
            let capped = Swift.min(Swift.max(limit, 1), 50)
            var rows = Database.pendingLoudnessTracks(capped)
            // The renderer passes the track it just started: measuring it first
            // means the user hears the normalized level on the first play
            // instead of whenever the id-ordered sweep reaches it.
            if let priorityId, priorityId > 0,
               let priority = Database.pendingLoudnessTrack(priorityId) {
                rows.removeAll { ($0["id"] as? NSNumber)?.int64Value == priorityId }
                rows.insert(priority, at: 0)
                if rows.count > capped { rows = Array(rows.prefix(capped)) }
            }
            var updated: [[String: Any]] = []
            var failed = 0

            for row in rows {
                guard let id = (row["id"] as? NSNumber)?.int64Value,
                      let path = row["file_path"] as? String else { continue }
                // Same boundary as every other path-taking operation: the row's
                // path must still resolve inside the library (a tampered DB row
                // must not make the shell decode an arbitrary file).
                guard Paths.isPathInLibrary(path) else {
                    DebugLog.file("LOUDNESS_FAIL id=\(id) reason=outside-library")
                    _ = Database.markTrackLoudnessFailed(id)
                    failed += 1
                    continue
                }
                if let measurement = Loudness.measure(atPath: path) {
                    if Database.setTrackLoudness(id, measurement.lufs, measurement.peak) {
                        updated.append([
                            "id": NSNumber(value: id),
                            "loudness_lufs": NSNumber(value: measurement.lufs),
                            "loudness_peak": NSNumber(value: measurement.peak),
                        ])
                    } else {
                        failed += 1
                    }
                } else {
                    DebugLog.file("LOUDNESS_FAIL id=\(id) reason=undecodable")
                    _ = Database.markTrackLoudnessFailed(id)
                    failed += 1
                }
            }

            var status = Database.loudnessStatus()
            status["analyzed"] = NSNumber(value: updated.count)
            status["failed"] = NSNumber(value: failed)
            status["updated"] = updated
            return status
        }
    }
}
