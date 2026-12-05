// FreePlayer shell — bridge ⇄ portable C++ core adapter.
//
// Every platform (macOS, iPad, iPhone) links the same core library and this
// file is the only Swift-side adapter: it owns the core's lifetime, hands the
// platform mechanisms to the C ABI (host services) and translates the bridge's
// `[Any]` arguments to JSON text and back. All data/business logic — settings,
// tracks, playlists, history, loudness, import, metadata, path policy, HTTP
// policy — lives in `core/`; nothing here duplicates it.
//
// The host keeps no method list. `BridgeHandler` asks `fp_core_has_method` on
// every call and hands ownership to `invokeAsync`, so a method moving from
// Swift into C++ (or appearing there) needs no host change. What remains here
// is lifetime, config assembly, the event sink trampoline and the synchronous
// helpers platform glue needs (dialogs, tray) — no bridge registry.
//
// The host supplies the platform-specific start configuration (platform id,
// fixed library directory, allowed import modes); the path derivation itself
// is shared so macOS and iOS cannot drift.

import Foundation

import FPCore

/// Result slot for the C reply callback.
///
/// The box is heap-allocated and retained across `fp_core_invoke` because the
/// core replies from a worker thread for asynchronous methods (import,
/// reset-from-file, cover reads): a stack object would be gone by then. The
/// matching release happens on the main queue, after the reply has been
/// delivered to the bridge.
private final class CoreReplyBox {
    var json: String?
    var error: String?
    var call: BridgeCall?
}

private let coreReplyTrampoline: @convention(c) (UInt64, UnsafePointer<CChar>?,
                                                  UnsafePointer<CChar>?,
                                                  UnsafeMutableRawPointer?) -> Void = {
    _, json, error, user in
    guard let user else { return }
    let box = Unmanaged<CoreReplyBox>.fromOpaque(user).takeUnretainedValue()
    if let error { box.error = String(cString: error) }
    if let json { box.json = String(cString: json) }
    // A core worker thread must never touch the WebView: hop to the main queue
    // before settling the bridge promise (evaluateJavaScript is main-only).
    DispatchQueue.main.async {
        CoreClient.finish(box: box)
        Unmanaged<CoreReplyBox>.fromOpaque(user).release()
    }
}

private let coreEventTrampoline: @convention(c) (UnsafePointer<CChar>?,
                                                 UnsafePointer<CChar>?,
                                                 UnsafeMutableRawPointer?) -> Void = {
    channel, json, _ in
    guard let channel, let json else { return }
    CoreBridge.shared.deliverEvent(channel: String(cString: channel),
                                   json: String(cString: json))
}

/// Bridge arguments are a positional array; everything the renderer sends is
/// JSON-representable (no Data/Date). A failure to encode must reject the call
/// instead of silently sending "[]" — that is how shape bugs stayed invisible.
private func encodeBridgeArgs(_ args: [Any]) -> String? {
    if args.isEmpty { return "[]" }
    guard let data = try? JSONSerialization.data(withJSONObject: args),
          let text = String(data: data, encoding: .utf8) else {
        return nil
    }
    return text
}

private func decodeBridgeJSON(_ json: String) -> Any? {
    guard let data = json.data(using: .utf8) else { return nil }
    // .fragmentsAllowed: replies are often bare numbers/strings/bools
    // (`getPlatform`, `createPlaylist` rowid, `setSetting` bool), which
    // JSONSerialization rejects at the top level without the flag.
    return try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
}

/// Synchronous core invocation for host glue code (platform dialogs need a
/// setting or a sidecar path right now instead of a promise). Only methods the
/// core handles synchronously answer here; everything else returns nil.
private func coreSyncInvoke(_ method: String, args: [Any] = []) -> Any? {
    guard let argsJSON = encodeBridgeArgs(args) else { return nil }
    var buffer = [CChar](repeating: 0, count: 2 * 1024 * 1024)
    let ok = method.withCString { methodPointer in
        argsJSON.withCString { argsPointer in
            fp_core_invoke_sync(methodPointer, argsPointer, &buffer, buffer.count)
        }
    }
    guard ok != 0 else { return nil }
    return decodeBridgeJSON(String(cString: buffer))
}

private func lastCoreError() -> String {
    var buffer = [CChar](repeating: 0, count: 1024)
    _ = fp_core_last_error(&buffer, Int32(buffer.count))
    return String(cString: buffer)
}

enum CoreBridge {
    /// Start the core with the host's platform identity and paths.
    ///
    /// - Parameters:
    ///   - platformId: "macos" | "ios" (the renderer's getPlatform and the
    ///     core's path-style selection use it).
    ///   - libraryDir: fixed in-sandbox library directory (iOS); nil means the
    ///     macOS behaviour — open the config-dir fallback and adopt the
    ///     `library_dir` the user picked on a previous run.
    ///   - allowedImportModes: import capabilities; nil derives them from the
    ///     platform bridge (macOS copy+symlink, iOS copy-only).
    /// Returns false when the core failed to start; the host treats that as
    /// fatal (its databases are unusable).
    static func start(platformId: String? = nil,
                      libraryDir: String? = nil,
                      allowedImportModes: Set<String>? = nil) -> Bool {
        let platform = platformId
            ?? AppContext.shared.platformBridge?.platformId
            ?? "macos"
        let modes = allowedImportModes
            ?? AppContext.shared.platformBridge?.allowedImportModes
            ?? ["copy", "symlink"]
        return shared.start(platformId: platform, libraryDir: libraryDir,
                            allowedImportModes: modes)
    }

    /// Stop the core: drains in-flight async work (imports) before closing its
    /// database connections. Called from applicationWillTerminate (macOS) and
    /// UIApplication.willTerminate (iOS).
    static func stop() {
        fp_core_stop()
    }

    /// Point the core's tracks database at a library directory (first-run
    /// onboarding and "change library directory" both need this).
    static func setLibraryDir(_ directory: String) {
        shared.setLibraryDir(directory)
    }

    // ── synchronous helpers for the platform layer (dialogs, tray) ─────────
    // Platform code needs a value right now instead of a promise; the core's
    // synchronous method set answers on the calling thread.

    static func setting(_ key: String) -> Any? {
        coreSyncInvoke("getSetting", args: [key])
    }

    static func settingBool(_ key: String, _ fallback: Bool) -> Bool {
        guard let value = setting(key) else { return fallback }
        if let number = value as? NSNumber { return number.boolValue }
        if let text = value as? String {
            let lower = text.lowercased()
            return lower == "true" || lower == "1" || lower == "1.0"
                || lower == "yes" || lower == "on"
        }
        return fallback
    }

    static func setSetting(_ key: String, _ value: Any) -> Bool {
        // Same wire shape the renderer uses: one {key, value} object. The core
        // owns the key/value policy (unknown or native-only keys are rejected).
        guard let result = coreSyncInvoke("setSetting", args: [["key": key, "value": value]]) else {
            return false
        }
        if let number = result as? NSNumber { return number.boolValue }
        return result as? Bool ?? false
    }

    static func track(_ trackId: Int64) -> [String: Any]? {
        guard let value = coreSyncInvoke("getTrack", args: [trackId]) else { return nil }
        return value as? [String: Any]
    }

    static func setTrackLrc(trackId: Int64, path: String) -> Bool {
        guard let value = coreSyncInvoke("setLrc", args: [["trackId": trackId, "lrcPath": path]]) else {
            return false
        }
        return (value as? NSNumber)?.boolValue ?? false
    }

    static func resetDatabase() -> Bool {
        guard let value = coreSyncInvoke("resetDatabaseData") else { return false }
        return (value as? NSNumber)?.boolValue ?? false
    }

    static func decodeText(_ data: Data) -> String? {
        guard !data.isEmpty else { return nil }
        var buffer = [CChar](repeating: 0, count: max(1024, data.count * 4 + 16))
        let written = data.withUnsafeBytes { raw -> Int32 in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: CChar.self) else { return -1 }
            return fp_core_decode_text(base, data.count, &buffer, buffer.count)
        }
        guard written >= 0 else { return nil }
        return String(cString: buffer)
    }

    /// Record a directory a native picker returned (S7 trusted scan roots).
    static func addTrustedScanRoot(_ directory: String) {
        directory.withCString { fp_core_add_trusted_scan_root($0) }
    }

    /// Media containment/format policy used by platform glue and tests; the
    /// media:// scheme itself asks the core (`fp_core_media_open`) now.
    static func isPathInLibrary(_ path: String) -> Bool {
        path.withCString { fp_core_is_path_in_library($0) != 0 }
    }

    static func isAudioFile(_ path: String) -> Bool {
        path.withCString { fp_core_is_audio_path($0) != 0 }
    }

    // ── dispatch ────────────────────────────────────────────────────────────

    /// 1 when the portable core owns `method`. `BridgeHandler` asks this on
    /// every call instead of maintaining a host-side list.
    static func hasMethod(_ method: String) -> Bool {
        method.withCString { fp_core_has_method($0) != 0 }
    }

    /// Hand one bridge call to the core. The bridge encodes arguments as a JSON
    /// array and the core speaks the same wire format, so no shape translation
    /// happens here — one less place for the two sides to disagree.
    static func invokeAsync(_ call: BridgeCall) {
        guard let argsJSON = encodeBridgeArgs(call.args) else {
            call.reject("could not encode bridge arguments for \(call.method)")
            return
        }
        let box = CoreReplyBox()
        box.call = call
        let user = Unmanaged.passRetained(box).toOpaque()
        call.method.withCString { methodPointer in
            argsJSON.withCString { argsPointer in
                fp_core_invoke(methodPointer, argsPointer, call.id.uint64Value,
                               coreReplyTrampoline, user)
            }
        }
    }

    fileprivate static let shared = CoreClient()
}

/// The Swift side of the C ABI. Owns the core's lifetime and translates the
/// bridge's `[Any]` arguments to JSON text and back.
final class CoreClient {
    private var started = false
    private var hostBoxes: [AnyObject] = []

    // ── lifecycle ───────────────────────────────────────────────────────────

    /// Config DB location: the per-platform Application Support directory.
    /// FP_DB is a dev-binary convenience and never applies to a bundled .app.
    static func defaultConfigDbPath() -> String {
        if let env = ProcessInfo.processInfo.environment["FP_DB"], !env.isEmpty {
            let bundlePath = Bundle.main.bundlePath
            let isDevBinary = bundlePath.contains("/DerivedData/")
                || bundlePath.hasPrefix("/tmp/")
                || bundlePath.hasPrefix("/var/")
                || bundlePath.contains("/Build/Products/")
            let isAppBundle = bundlePath.hasSuffix(".app")
            if isDevBinary || !isAppBundle {
                NSLog("[core] FP_DB override: %@", env)
                return env
            }
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory,
                                               in: .userDomainMask).first!
        return support.appendingPathComponent("freeplayer/freeplayer.db").path
    }

    /// Start the core with the host's platform identity and paths.
    ///
    /// - platformId: `"macos"` / `"ios"`; the core uses it for path style and
    ///   the renderer's `getPlatform` comes from the platform layer.
    /// - libraryDir: fixed in-sandbox library (iOS). nil keeps the macOS
    ///   behaviour: the tracks DB starts next to the config DB and the
    ///   `library_dir` recorded in the config DB is adopted after start.
    /// - allowedImportModes: import capabilities (macOS copy+symlink,
    ///   iOS copy-only).
    ///
    /// Paths are derived per platform here, in one place, so both platforms
    /// agree with `Core.getDiagnosticsPath`:
    ///   config DB       <Application Support>/freeplayer/freeplayer.db
    ///   tracks DB       <libraryDir>/tracks.db (libraryDir) or next to config
    ///   app support     <Application Support>/freeplayer
    ///   diagnostics dir <Application Support>/FreePlayer/diagnostics
    @discardableResult
    func start(platformId: String, libraryDir: String?,
               allowedImportModes: Set<String>) -> Bool {
        guard !started else { return true }
        var config: [String: Any] = [
            "platform": platformId,
            "config_db": Self.defaultConfigDbPath(),
            "verbose": AppContext.shared.verboseLogging,
            "allowed_import_modes": Array(allowedImportModes).sorted(),
        ]
        if let support = FileManager.default.urls(for: .applicationSupportDirectory,
                                                  in: .userDomainMask).first {
            config["app_support"] = support.appendingPathComponent("freeplayer").path
            // Same location the shell has always documented (and DebugLog used
            // to create itself), so users keep finding diagnostics where the
            // docs say they are.
            config["diagnostics_dir"] = support
                .appendingPathComponent("FreePlayer/diagnostics", isDirectory: true).path
        }
        if let libraryDir, !libraryDir.isEmpty {
            // iOS: the library is fixed inside the app container, so the core
            // opens <libraryDir>/tracks.db on the first launch already.
            config["library_dir"] = libraryDir
        }

        guard let data = try? JSONSerialization.data(withJSONObject: config),
              let text = String(data: data, encoding: .utf8) else {
            NSLog("[core] could not encode the start config")
            return false
        }
        let rc = text.withCString { fp_core_start($0) }
        guard rc == 0 else {
            NSLog("[core] start failed: %@", lastCoreError())
            return false
        }
        started = true
        installHostServices()
        if let libraryDir, !libraryDir.isEmpty {
            // Record the host-supplied library as the persisted setting: the
            // renderer's isSetup()/onboarding reads it from the config DB, and
            // switchTracks() is a no-op for the path the core already opened.
            fp_core_set_library_dir(libraryDir)
        } else {
            // The core opened the config DB itself; adopt the library directory
            // the user picked on a previous run (it lives in that database).
            let setup = coreSyncInvoke("isSetup") as? [String: Any]
            if let libraryDir = setup?["libraryDir"] as? String, !libraryDir.isEmpty {
                fp_core_set_library_dir(libraryDir)
            }
        }
        fp_core_set_event_sink(coreEventTrampoline, nil)
        NSLog("[core] started for %@", platformId)
        return true
    }

    /// Hand the platform mechanisms (AVFoundation PCM decoding, CoreFoundation
    /// text decoding, ImageIO cover normalisation, URLSession transport) to the
    /// core. The core keeps the policy; these objects are just mechanism, and
    /// they stay alive for the process lifetime via hostBoxes.
    private func installHostServices() {
        let decoder = AVDecoderBox()
        let http = HttpBox()
        hostBoxes = [decoder, http]
        var services = fp_host_services()
        services.decoder.user = Unmanaged.passUnretained(decoder).toOpaque()
        services.decoder.open = fpDecodeOpen
        services.decoder.read = fpDecodeRead
        services.decoder.close = fpDecodeClose
        // The text decoder is stateless; a non-null user pointer is only the
        // "installed" flag the core checks.
        services.text_decoder.user = Unmanaged.passUnretained(self).toOpaque()
        services.text_decoder.decode = fpTextDecode
        services.image_codec.user = Unmanaged.passUnretained(self).toOpaque()
        services.image_codec.to_jpeg = fpImageToJpeg
        services.http_client.user = Unmanaged.passUnretained(http).toOpaque()
        services.http_client.get = fpHttpGet
        fp_core_set_host_services(&services)
    }

    func setLibraryDir(_ directory: String) {
        guard started else { return }
        directory.withCString { path in
            fp_core_set_library_dir(path)
        }
        let message = lastCoreError()
        if !message.isEmpty {
            NSLog("[core] could not switch the tracks database: %@", message)
        }
    }

    /// Settle the bridge promise from the box. Runs on the main thread.
    fileprivate static func finish(box: CoreReplyBox) {
        guard let call = box.call else { return }
        if let error = box.error {
            call.reject(error)
            return
        }
        guard let json = box.json else {
            call.reply(nil)
            return
        }
        guard let value = decodeBridgeJSON(json) else {
            call.reject("core returned an unparsable reply")
            return
        }
        call.reply(value)
    }

    // ── events ──────────────────────────────────────────────────────────────

    /// Outbound core events (eq sync, playback-control, menu, audio-recovery).
    /// Until the event channels are unified they are forwarded to the same
    /// window hooks the Swift push paths use, so the renderer needs no change.
    func deliverEvent(channel: String, json: String) {
        let payload = decodeBridgeJSON(json) ?? NSNull()
        DispatchQueue.main.async {
            switch channel {
            case "eq":
                BridgeEmitter.push("_pushEq", payload)
            case "playback-control":
                BridgeEmitter.push("_pushControl", ["action": payload])
            case "media-key":
                BridgeEmitter.push("_pushMediaKey", payload)
            case "track-changed":
                // Core-side playStart tells the host which track is now playing
                // (tray title / Control Center), replacing the direct call the
                // Swift handler used to make.
                if let track = payload as? [String: Any] {
                    AppContext.shared.platformBridge?.trackChanged(track: track)
                }
            default:
                BridgeEmitter.push(channel, payload)
            }
        }
    }
}
