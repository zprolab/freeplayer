// FreePlayer shell — fp layer: play sessions + listening stats.
// Split out of FPBridge.swift; wired up by FPBridge.registerAll.

import Foundation

extension FPBridge {

    static func registerPlayback(into core: BridgeCore) {
        // ── Playback history ──
        core.register("playStart") { call in
            let tid = (call.args.first as? NSNumber)?.int64Value ?? 0
            let sid = Database.startPlaySession(tid)
            if let track = Database.getTrackById(tid) as? [String: Any] {
                AppContext.shared.platformBridge?.trackChanged(track: track) // tray / Control Center
            }
            call.reply(NSNumber(value: sid))
        }

        core.register("playEnd") { call in
            let d = call.args.first as? [String: Any] ?? [:]
            call.reply(Database.endPlaySession(
                (d["sessionId"] as? NSNumber)?.int64Value ?? 0,
                (d["durationSeconds"] as? NSNumber)?.doubleValue ?? 0,
                (d["playPercentage"] as? NSNumber)?.doubleValue ?? 0))
        }

        // ── Stats ──
        core.register("getPlayHistory") { call in
            var limit = (call.args.first as? NSNumber)?.intValue ?? 50
            if limit < 1 || limit > 1000 { limit = 50 }
            DispatchQueue.global(qos: .userInitiated).async {
                DispatchQueue.main.async { call.reply(Database.getPlayHistory(limit)) }
            }
        }

        core.register("getStats") { call in
            // Only the two known rankings, so the renderer cannot inject SQL.
            let metric = (call.args.first as? String) == "time" ? "time" : "plays"
            DispatchQueue.global(qos: .userInitiated).async {
                DispatchQueue.main.async { call.reply(Database.getListeningStats(metric)) }
            }
        }

        core.register("queryStats") { call in
            // Extended Stats plugin: paginated, whitelisted views only. The
            // DB layer validates every identifier and binds the search text.
            let params = (call.args.first as? [String: Any]) ?? [:]
            DispatchQueue.global(qos: .userInitiated).async {
                DispatchQueue.main.async { call.reply(Database.queryStats(params)) }
            }
        }

        // ── Dynamic volume (per-track loudness measurement) ──
        core.register("loudnessStatus") { call in
            // A three-row aggregate; the DB lock is held for microseconds, but
            // keep it off the main thread like every other tracks-DB read.
            DispatchQueue.global(qos: .utility).async {
                DispatchQueue.main.async { call.reply(Database.loudnessStatus()) }
            }
        }

        core.register("analyzeLoudness") { call in
            // Decoding a track is slow (hundreds of ms to seconds), so the
            // renderer asks for a small batch and loops. Limit and flags are
            // validated here: the renderer is untrusted input.
            let options = (call.args.first as? [String: Any]) ?? [:]
            var limit = (options["limit"] as? NSNumber)?.intValue ?? 2
            if limit < 1 || limit > 10 { limit = 2 }
            let retryFailed = (options["retryFailed"] as? NSNumber)?.boolValue ?? false
            let trackId = (options["trackId"] as? NSNumber)?.int64Value
            DispatchQueue.global(qos: .utility).async {
                let result = LoudnessAnalyzer.analyzePending(
                    limit: limit, retryFailed: retryFailed, priorityId: trackId)
                DispatchQueue.main.async { call.reply(result) }
            }
        }
    }
}
