// FreePlayer shell — WKScriptMessageHandler transport.
//
// The transport is only a pump: security gate + console capture + reply
// serialization. Every real method is owned somewhere else:
//   • a method the portable C++ core advertises (`fp_core_has_method`) is
//     JSON-encoded and handed to `fp_core_invoke` — the core answers through
//     its own reply callback and the host settles the renderer promise;
//   • otherwise a platform handler from the table installed at construction
//     (dialogs, windows, media keys) runs;
//   • otherwise the promise is rejected with `not implemented: <method>`.
// There is no Swift method registry any more: the core can gain or lose a
// method without the host re-registering anything.

import Foundation
import WebKit
import os

private let bridgeLog = Logger(subsystem: "com.zprolab.FreePlayer", category: "bridge")

/// Pushes outbound bridge events to every FreePlayer webview as
/// `window.freeplayer.<channel>(<json>)` — the EQ sync path today, media-key
/// / tray pushes if they ever route through the core.
enum BridgeEmitter {
    static func push(_ channel: String, _ payload: Any) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let js = "window.freeplayer.\(channel)(\(json))"
        AppContext.shared.webView?.evaluateJavaScript(js)
        AppContext.shared.eqWebView?.evaluateJavaScript(js)
    }
}

/// A single bridge invocation. Handlers may reply asynchronously (background
/// queue, delayed picker callback, …). reply/reject are one-shot: the first
/// call wins, everything after is ignored (the renderer's pending map already
/// drops late resolves — this guard makes the native side match).
final class BridgeCall {
    let id: NSNumber
    let method: String
    let args: [Any]

    private let replyFn: (Any?) -> Void
    private let rejectFn: (String?) -> Void
    private let gate = NSLock()
    private var finished = false

    init(id: NSNumber, method: String, args: [Any],
         reply: @escaping (Any?) -> Void,
         reject: @escaping (String?) -> Void) {
        self.id = id
        self.method = method
        self.args = args
        self.replyFn = reply
        self.rejectFn = reject
    }

    func reply(_ obj: Any?) {
        gate.lock(); defer { gate.unlock() }
        guard !finished else { return }
        finished = true
        replyFn(obj)
    }

    func reject(_ why: String?) {
        gate.lock(); defer { gate.unlock() }
        guard !finished else { return }
        finished = true
        rejectFn(why)
    }
}

final class BridgeHandler: NSObject, WKScriptMessageHandler {

    /// Platform methods, captured at construction. Core-owned names are
    /// deliberately absent: `route` asks the core on every call so the two
    /// layers cannot drift into a hard-coded host-side method list.
    private let platformHandlers: [String: (BridgeCall) -> Void]

    init(platformHandlers: [String: (BridgeCall) -> Void]) {
        self.platformHandlers = platformHandlers
        super.init()
    }

    // S16: page console output goes to the system log — truncate and redact
    // common secret patterns (Bearer tokens, api keys, passwords, auth headers).
    private static let redactionPatterns: [NSRegularExpression] = [
        #"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+"#,
        #"(?i)(api[_-]?key\s*[:=]\s*)[^\s,;]+"#,
        #"(?i)(password\s*[:=]\s*)[^\s,;]+"#,
        #"(?i)(authorization\s*[:=]\s*)[^\s,;]+"#,
    ].compactMap { try? NSRegularExpression(pattern: $0) }

    private static func redactConsole(_ msg: String) -> String {
        var m = msg
        if m.count > 300 { m = String(m.prefix(300)) }
        for re in redactionPatterns {
            m = re.stringByReplacingMatches(
                in: m, options: [], range: NSRange(location: 0, length: (m as NSString).length),
                withTemplate: "$1***")
        }
        return m
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard message.name == "freeplayer" else { return }
        // S2: only main-frame messages from a webview this app owns
        guard message.frameInfo.isMainFrame,
              let webView = message.webView,
              AppContext.shared.isAppWebView(webView) else { return }
        guard let body = message.body as? [String: Any],
              let idNum = body["id"] as? NSNumber,
              let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []

        func reply(_ mid: NSNumber, _ obj: Any?) {
            // A non-finite NSNumber (NaN/±Infinity) is not valid JSON. The
            // serializer path in `replyJSON` replaces them with null; log the
            // degradation so a NaN duration/gain is still visible in the log.
            if let num = obj as? NSNumber, !num.doubleValue.isFinite {
                NSLog("[shell] reply: non-finite number sent to renderer, replying null (id=%@)", mid)
            }
            guard let json = Self.replyJSON(obj) else {
                NSLog("[shell] reply failed for %@", mid)
                return
            }
            // P1: JSON is safe from JSONSerialization; defense-in-depth: verify encoding
            guard json.data(using: .utf8) != nil else {
                NSLog("[shell] reply: json encoding failed for %@", mid)
                return
            }
            DebugLog.file("BRIDGE_REPLY id=\(mid.int64Value) method=\(method) bytes=\(json.utf8.count) from=\(Self.summarise(obj))")
            webView.evaluateJavaScript("window.freeplayer._resolve(\(mid.int64Value), \(json))")
        }

        func reject(_ mid: NSNumber, _ why: String?) {
            // A bare String is a valid JS value but an INVALID JSONSerialization
            // top-level object: it raises NSInvalidArgumentException, which `try?`
            // cannot catch (it is an ObjC exception, not a Swift error), so the
            // old `?? "\"error\""` fallback was unreachable and every rejection
            // aborted the process. Use the same fragmentsAllowed path reply()
            // uses.
            let data = try? JSONSerialization.data(withJSONObject: why ?? "error", options: [.fragmentsAllowed])
            let json = data.flatMap { String(data: $0, encoding: .utf8) } ?? "\"error\""
            // P1: JSON is safe from JSONSerialization; defense-in-depth: verify encoding
            guard json.data(using: .utf8) != nil else {
                NSLog("[shell] reject: json encoding failed for %@", mid)
                return
            }
            DebugLog.file("BRIDGE_REJECT id=\(mid.int64Value) method=\(method) reason=\(json)")
            webView.evaluateJavaScript("window.freeplayer._reject(\(mid.int64Value), \(json))")
        }

        // Trivial system events stay here for zero routing overhead
        if method == "__ready" {
            bridgeLog.info("bridge ready: \(webView.url?.absoluteString ?? "?")")
            if UserDefaults.standard.bool(forKey: "FP_SPECTRO_TEST") {
                webView.evaluateJavaScript("window.__FP_SPECTRO_TEST = true;")
            }
            return
        }
        if method == "__console" {
            let a = args
            let level = (a.first as? String) ?? "log"
            let message = Self.redactConsole((a.count > 1 && a[1] is String) ? (a[1] as! String) : "")
            NSLog("[page %@] %@", level, message)
            DebugLog.file("PAGE level=\(level) message=\(message)")
            return
        }

        // M7: verbose IPC logging
        if AppContext.shared.verboseLogging { NSLog("[shell] method=%@", method) }
        DebugLog.file("BRIDGE method=\(method) args=\(args.map { Self.summarise($0) }.joined(separator: ";"))")

        let call = BridgeCall(id: idNum, method: method, args: args,
                              reply: { reply(idNum, $0) },
                              reject: { reject(idNum, $0) })
        route(call)
    }

    /// Dispatch one renderer call: core-owned first (the C++ core is the owner
    /// of the business surface), then the platform table, then rejection.
    /// Exposed for the unit tests; the transport always goes through here.
    func route(_ call: BridgeCall) {
        if CoreBridge.hasMethod(call.method) {
            CoreBridge.invokeAsync(call)
            return
        }
        if let handler = platformHandlers[call.method] {
            handler(call)
            return
        }
        call.reject("not implemented: \(call.method)")
    }

    /// Serialize a reply for `window.freeplayer._resolve`. Non-finite numbers
    /// (NaN/±Infinity — e.g. a duration or gain) become null anywhere in the
    /// value: JSONSerialization raises an ObjC exception for them, which `try?`
    /// cannot catch and which aborts the process.
    static func replyJSON(_ obj: Any?) -> String? {
        guard let obj else { return "null" }
        if obj is NSNull { return "null" }
        guard let data = try? JSONSerialization.data(withJSONObject: sanitized(obj),
                                                     options: [.fragmentsAllowed]),
              let json = String(data: data, encoding: .utf8) else { return nil }
        return json
    }

    private static func sanitized(_ value: Any) -> Any {
        // Bool must be checked first: it also bridges to NSNumber, and
        // re-boxing it as a number would turn `true` into `1` in the JSON.
        if value is Bool { return value }
        if let number = value as? NSNumber {
            return number.doubleValue.isFinite ? number : NSNull()
        }
        if let array = value as? [Any] { return array.map(sanitized) }
        if let object = value as? [String: Any] { return object.mapValues(sanitized) }
        return value
    }

    /// Bridge payloads are summarised, never dumped: arguments and replies carry
    /// secrets and bulk data (plugin.<id>.apiToken, cover base64, LRC text,
    /// imported file lists) and the diagnostics log is written to disk. The
    /// page-console path already redacts; this covers the bridge path, which
    /// used to log the whole payload verbatim.
    static func summarise(_ value: Any?) -> String {
        guard let value else { return "nil" }
        switch value {
        case is NSNull: return "null"
        case let s as String: return "string(len=\(s.count))"
        case let a as [Any]: return "array(count=\(a.count))"
        case let d as [String: Any]: return "dict(keys=\(d.keys.sorted().joined(separator: ",")))"
        case let n as NSNumber: return "number(\(n))"
        default: return String(describing: type(of: value))
        }
    }
}
