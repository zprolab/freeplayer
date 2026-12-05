// FreePlayer shell — media:// + app:// scheme handlers.
//   media://<percent-encoded path>  — library audio (Range support for <audio>)
//   app://<relative path>           — bundled web assets (prod UI)
//
// The portable core owns the rules: traverse-safe asset lookup with the MIME
// table, library containment/audio allowlist, HTTP Range parsing and the 32 MiB
// cap. This file is only the WKURLSchemeTask pump: it turns the core's
// lookup/open facts into HTTPURLResponses and streams bytes into the WebView
// with bounded main-thread pressure.
//
// macOS registers "app"; iOS reserves that scheme and registers "fpapp". The
// same handler serves both — `UIScheme` is the one place that knows which.

import Foundation
import WebKit
import os
import FPCore

private let schemeLog = Logger(subsystem: "com.zprolab.FreePlayer", category: "scheme")

// P10: Named constants for streaming configuration
private let kStreamChunkSize: UInt64 = 64 * 1024        // 64KB per core read
private let kStreamBatchChunks = 16                       // 16 chunks = 1MB per main-queue hop
private let kStreamMaxInFlight = 8                        // max ~8MB queued on main thread
private let kStreamBackoffUs: UInt32 = 2000               // 2ms backoff poll interval

// P4: Use DebugLog for file-based diagnostics (DEBUG only)
private func schemeDiag(_ msg: String) {
    DebugLog.file(msg, to: "scheme-diag.log")
}

// S11: mirror the page's own CSP meta tag (index.html — including the
// `blob:` script allowance the plugin worker sandbox needs) — the app://
// response must not change what the bundled page is allowed to do — plus
// nosniff. Keep in sync with index.html's meta.
private let kAppCSP = "default-src 'self'; script-src 'self' blob:;"
    + " style-src 'self' 'unsafe-inline';"
    + " media-src 'self' media:; img-src 'self' data: media:;"
    + " font-src 'self'; connect-src 'self' app: ws://localhost:*"

/// The bundled-UI scheme this host registers. The policy (navigation gate) and
/// the scheme handler must agree on it, so it lives in one helper.
enum UIScheme {
#if os(iOS)
    /// iOS reserves `app://`, so the bundled UI is served from `fpapp://`.
    static let current = "fpapp"
#else
    static let current = "app"
#endif

    /// Both spellings reach the asset branch: the handler is shared by the two
    /// platforms and accepting either keeps a dev binary / test host working.
    static func isAsset(_ scheme: String?) -> Bool {
        scheme == "app" || scheme == "fpapp"
    }
}

final class SchemeHandler: NSObject, WKURLSchemeHandler {

    // Per-task cancellation flags (main-thread dictionary; the streaming loop
    // reads the flag from a background queue). WKURLSchemeTask is an AnyObject
    // with no stable identity — Objective-C pointer hashing, Swift identity.
    private var stoppedTasks: [ObjectIdentifier: AtomicBool] = [:]

    private func stoppedFlagForTask(_ task: any WKURLSchemeTask) -> AtomicBool {
        let key = ObjectIdentifier(task)
        if let flag = stoppedTasks[key] { return flag }
        let flag = AtomicBool(false)
        stoppedTasks[key] = flag
        return flag
    }

    private func clearStoppedFlag(_ task: any WKURLSchemeTask) {
        stoppedTasks.removeValue(forKey: ObjectIdentifier(task))
    }

    private func fail(_ task: any WKURLSchemeTask, _ code: Int32, _ message: String) {
        task.didFailWithError(NSError(domain: "FreePlayerShell", code: Int(code),
                                      userInfo: [NSLocalizedDescriptionKey: message]))
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else {
            fail(task, 400, "missing request url")
            return
        }
        schemeLog.info("start \(url.absoluteString)")
        schemeDiag("start \(url.absoluteString)")
        let rangeHeader = task.request.value(forHTTPHeaderField: "Range") ?? "none"
        DebugLog.file("MEDIA_REQUEST url=\(url.absoluteString) range=\(rangeHeader)")

        if UIScheme.isAsset(url.scheme) {
            serveAsset(task, url: url)
            return
        }
        if url.scheme == "media" {
            serveMedia(task, url: url)
            return
        }
        fail(task, 400, "unknown scheme \(url.scheme ?? "?")")
    }

    // ── app:// / fpapp:// — bundled web assets ──────────────────────────────
    //
    // WKWebView gives `app://index.html` an empty path and
    // `fpapp://localhost/index.html` the path "/index.html"; the core resolves
    // "" to index.html and pins every path inside the web root (no ".." or
    // symlink escapes), so the host no longer standardises anything.

    private func serveAsset(_ task: any WKURLSchemeTask, url: URL) {
        guard let root = AppContext.shared.webRoot else {
            fail(task, 400, "web root not configured")
            return
        }
        let path = url.path
        var mime = [CChar](repeating: 0, count: 128)
        var size: Int64 = 0
        let found = root.withCString { rootPointer in
            path.withCString { pathPointer in
                fp_core_asset_lookup(rootPointer, pathPointer, &mime, mime.count, &size)
            }
        }
        guard found == 1, size >= 0 else {
            fail(task, Int32(ENOENT), "\(root)\(path)")
            return
        }

        var buffer = [CChar](repeating: 0, count: max(1, Int(size)))
        var readSize: Int64 = 0
        func read() -> Int32 {
            root.withCString { rootPointer in
                path.withCString { pathPointer in
                    fp_core_asset_read(rootPointer, pathPointer, &buffer, buffer.count, &readSize)
                }
            }
        }
        var result = read()
        if result == -1 {
            // The file grew between lookup and read: reallocate exactly once.
            buffer = [CChar](repeating: 0, count: max(1, Int(readSize)))
            result = read()
        }
        guard result == 1 else {
            fail(task, Int32(ENOENT), "\(root)\(path)")
            return
        }

        let data = Data(bytes: buffer, count: Int(readSize))
        // S11: no CSP/nosniff on app:// responses meant a compromised page
        // could load/execute attacker content under the app origin.
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": String(cString: mime),
            "Content-Length": "\(data.count)",
            "Cache-Control": "no-cache",
            "Content-Security-Policy": kAppCSP,
            "X-Content-Type-Options": "nosniff",
        ])!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
        schemeDiag("app:// served \(path.isEmpty ? "/index.html" : path) (\(data.count) bytes)")
    }

    // ── media:// — library audio with Range support ────────────────────────
    //
    // media://<encodeURIComponent(path)>: WebKit parses the escaped path as the
    // URL's authority (there is no other host component), so `host` IS the
    // decoded absolute path; `path` covers a normalised media:///Volumes/... form.

    private func serveMedia(_ task: any WKURLSchemeTask, url: URL) {
        let path = url.host.flatMap { $0.isEmpty ? nil : $0 } ?? url.path
        guard !path.isEmpty else {
            fail(task, 400, "empty media path")
            return
        }
        schemeDiag("media:// path=\(path)")

        let range = task.request.value(forHTTPHeaderField: "Range")
        var stream: OpaquePointer?
        var total: Int64 = 0
        var offset: Int64 = 0
        var length: Int64 = 0
        var partial: Int32 = 0
        var mime = [CChar](repeating: 0, count: 128)
        let opened: Int32 = path.withCString { pathPointer in
            let call: (UnsafePointer<CChar>?) -> Int32 = { rangePointer in
                fp_core_media_open(pathPointer, rangePointer, &stream, &total, &offset,
                                   &length, &partial, &mime, mime.count)
            }
            if let range { return range.withCString { call($0) } }
            return call(nil)
        }

        switch opened {
        case -3:
            // Policy denial: outside the library or not an audio type.
            DebugLog.file("MEDIA_REJECT path=\(path) reason=outside-library-or-unsupported-format")
            fail(task, 403, "media denied")
        case -2:
            // Unsatisfiable Range → 416 with Content-Range: bytes */size.
            let response = HTTPURLResponse(url: url, statusCode: 416, httpVersion: "HTTP/1.1", headerFields: [
                "Content-Range": "bytes */\(total)",
                "Content-Length": "0",
                "Accept-Ranges": "bytes",
            ])!
            let flag = stoppedFlagForTask(task)
            DispatchQueue.main.async {
                // #5: always clear the flag — an early return here would leak it
                if flag.value {
                    self.clearStoppedFlag(task)
                    return
                }
                task.didReceive(response)
                task.didFinish()
                self.clearStoppedFlag(task)
            }
        case 1:
            guard let stream else {
                fail(task, Int32(ENOENT), path)
                return
            }
            streamMedia(task, url: url, stream: stream, path: path,
                        mime: String(cString: mime), total: total,
                        offset: offset, length: length, partial: partial)
        default:
            // 0: file missing/unreadable (host 404). Any unexpected status is
            // also treated as "not found": the core only reports a policy
            // denial with -3, so a 403 here would blame the wrong cause.
            DebugLog.file("MEDIA_OPEN_FAILED path=\(path) status=\(opened)")
            fail(task, Int32(ENOENT), "media unavailable")
        }
    }

    private func streamMedia(_ task: any WKURLSchemeTask, url: URL,
                             stream: OpaquePointer, path: String, mime: String,
                             total: Int64, offset: Int64, length: Int64, partial: Int32) {
        let status = partial != 0 ? 206 : 200
        var headers: [String: String] = [
            "Content-Type": mime,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-cache",
        ]
        if status == 206 {
            headers["Content-Range"] = "bytes \(offset)-\(offset + max(0, length) - 1)/\(total)"
        }
        headers["Content-Length"] = "\(length)"
        let response = HTTPURLResponse(url: url, statusCode: status,
                                       httpVersion: "HTTP/1.1", headerFields: headers)!
        DebugLog.file("MEDIA_RESPONSE status=\(status) path=\(path) bytes=\(length)")

        // Per-task cancellation flag (stop on THIS task must not kill others)
        let stopped = stoppedFlagForTask(task)
        DispatchQueue.main.async {
            if !stopped.value { task.didReceive(response) }
        }

        // H1: read in 64KB chunks but flush to the main queue in ~1MB batches
        // with flow control (max ~8 batches in flight) so a large file can never
        // queue unbounded NSData on the main thread.
        let inFlight = AtomicInt(0)
        let finished = AtomicBool(false)
        DispatchQueue.global(qos: .userInitiated).async {
            var remaining = length
            let chunkSize = Int(kStreamChunkSize)
            let batchSize = kStreamBatchChunks * chunkSize
            var buffer = [UInt8](repeating: 0, count: chunkSize)
            var batch = Data(capacity: batchSize)

            func flush(_ data: Data) {
                inFlight.increment()
                DispatchQueue.main.async {
                    if !stopped.value && !finished.value {
                        task.didReceive(data)
                    }
                    inFlight.decrement()
                }
            }

            while remaining > 0, !stopped.value {
                let want = Int64(min(remaining, Int64(chunkSize)))
                let read = buffer.withUnsafeMutableBytes { raw -> Int64 in
                    fp_core_media_read(stream, raw.baseAddress, want)
                }
                if read <= 0 { break }
                batch.append(contentsOf: buffer[0..<Int(read)])
                remaining -= read
                if batch.count >= batchSize {
                    // Backpressure: wait until the main queue drains below the cap
                    while inFlight.current >= kStreamMaxInFlight, !stopped.value {
                        usleep(kStreamBackoffUs)
                    }
                    if stopped.value { break }
                    flush(batch)
                    batch.removeAll(keepingCapacity: true)
                }
            }
            if batch.count > 0, !stopped.value {
                while inFlight.current >= kStreamMaxInFlight, !stopped.value {
                    usleep(kStreamBackoffUs)
                }
                if !stopped.value { flush(batch) }
            }
            fp_core_media_close(stream)
            DispatchQueue.main.async {
                if !stopped.value && !finished.value {
                    finished.store(true)
                    task.didFinish()
                }
                self.clearStoppedFlag(task)
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        // NEW-5: only mark tasks we actually know — a post-completion stop must not
        // create a stuck flag that a future request (reusing the task pointer)
        // would inherit as an instant-cancel
        if let flag = stoppedTasks[ObjectIdentifier(task)] {
            flag.store(true)
        }
    }
}
