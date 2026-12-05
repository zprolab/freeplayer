// FreePlayer shell — plugin folder opener (macOS).
//
// Plugin listing, file reads and uninstall are core bridge methods now
// (portable PluginFS logic in core/src/core.cpp); the only platform piece is
// revealing the folder in Finder, which needs AppKit.

import AppKit

enum PluginFS {
    /// Same location the core uses for `plugins_dir` (the core creates it on
    /// start; this is only the path used by the Finder reveal).
    static func pluginsDir() -> String {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = support.appendingPathComponent("FreePlayer/plugins", isDirectory: true).path
        if !FileManager.default.fileExists(atPath: dir) {
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    static func openPluginsDir() {
        NSWorkspace.shared.open(URL(fileURLWithPath: pluginsDir()))
    }
}
