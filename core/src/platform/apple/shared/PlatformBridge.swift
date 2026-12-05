// FreePlayer shell — 平台分配层 (platform dispatch layer).
// Platform-specific operations that differ between macOS/iPad. BridgeBootstrap
// calls these for capabilities (platformId, allowedImportModes, uploadLrc,
// trackChanged) and asks `handlers()` for the platform method table that
// BridgeHandler installs at construction.
// IMPORTANT: no AppKit/UIKit types may appear in this protocol — the Router
// and Core/Bridge/UI sources must compile against the iOS SDK unchanged.

import Foundation

/// Abstracts every method the bridge needs that touches platform-only APIs
/// (file pickers, alerts, login item, plugins, window management). Each target
/// platform (macOS / iPad) provides its own conformance.
protocol PlatformBridge {
    // ── Platform identity / policy ──
    /// "macos" | "ios" — the renderer adapts its UI (getPlatform).
    var platformId: String { get }
    /// Import modes this platform permits. macOS: copy + symlink; the iOS
    /// sandbox is copy-only (defaults to both; iPad overrides).
    var allowedImportModes: Set<String> { get }

    // ── Window management ──
    func handleDragStart(sx: Double, sy: Double)
    func openEqWindow()
    func finishOnboarding()
    func setAppearance(dark: Bool)

    // ── Native dialogs ──
    func importDialog(reply: @escaping (Any?) -> Void)
    func selectLibraryDir(reply: @escaping (Any?) -> Void)
    func uploadLrc(trackId: Int64, audioPath: String, reply: @escaping (Any?) -> Void)
    /// Async because the confirmation dialog is modal/asynchronous on iPad: a
    /// synchronous Bool return could only ever report the pre-dialog default.
    func resetDatabase(reply: @escaping (Bool) -> Void)

    // ── Playback state (Control Center / tray) ──
    func sendPlaybackState(playing: Bool)
    func trackChanged(track: [String: Any])

    // ── Login item ──
    func getLoginItemSettings() -> [String: Any]
    func setLoginItemSettings(_ d: [String: Any]) -> Bool

    // ── Plugin folder ──
    /// Only the Finder reveal is platform work; listing/reading/uninstall are
    /// core bridge methods (they must behave identically on every host).
    func openPluginsDir()
}

extension PlatformBridge {
    /// macOS default: both import modes (copy + symlink).
    var allowedImportModes: Set<String> { ["copy", "symlink"] }

    /// 平台分配层：把平台专属方法映射成 bridge handler 表，BridgeHandler 在构造时
    /// 安装。核心方法优先（`fp_core_has_method`）并在调用时动态解析，这张表只是
    /// 原生能力的回退，不再有 Swift 侧的通用方法注册表。
    func handlers() -> [String: (BridgeCall) -> Void] {
        var handlers: [String: (BridgeCall) -> Void] = [:]
        handlers["getPlatform"] = { call in
            call.reply(self.platformId)
        }
        handlers["__dragStart"] = { call in
            self.handleDragStart(sx: call.args.first as? Double ?? 0,
                                 sy: (call.args.count > 1 ? call.args[1] as? Double : 0) ?? 0)
        }
        handlers["openEqWindow"] = { call in
            self.openEqWindow(); call.reply(true)
        }
        handlers["finishOnboarding"] = { call in
            self.finishOnboarding(); call.reply(true)
        }
        handlers["setAppearance"] = { call in
            let d = call.args.first as? [String: Any] ?? [:]
            self.setAppearance(dark: (d["dark"] as? Bool) ?? true)
            call.reply(true)
        }
        handlers["resetDatabase"] = { call in
            self.resetDatabase { call.reply($0) }
        }
        handlers["sendPlaybackState"] = { call in
            let d = call.args.first as? [String: Any] ?? [:]
            self.sendPlaybackState(playing: (d["isPlaying"] as? NSNumber)?.boolValue ?? false)
            call.reply(NSNull())
        }
        handlers["getLoginItemSettings"] = { call in
            call.reply(self.getLoginItemSettings())
        }
        handlers["setLoginItemSettings"] = { call in
            let d = call.args.first as? [String: Any] ?? [:]
            call.reply(["ok": self.setLoginItemSettings(d)])
        }
        handlers["openPluginsDir"] = { call in
            self.openPluginsDir(); call.reply(true)
        }
        handlers["importDialog"] = { call in
            self.importDialog { call.reply($0) }
        }
        handlers["selectLibraryDir"] = { call in
            self.selectLibraryDir { call.reply($0) }
        }
        // The lyrics upload dialog is platform work, but the track lookup and
        // the DB record are core work: this handler wires the two together.
        handlers["uploadLrc"] = { call in
            let trackId = (call.args.first as? NSNumber)?.int64Value ?? 0
            guard let track = CoreBridge.track(trackId),
                  let audioPath = track["file_path"] as? String else {
                call.reply(["error": "Track not found"])
                return
            }
            self.uploadLrc(trackId: trackId, audioPath: audioPath) { call.reply($0) }
        }
        return handlers
    }
}
