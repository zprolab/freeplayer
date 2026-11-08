// FreePlayer shell — import pipeline (M3): trusted-root directory scan and
// the concurrent extract → copy/symlink → batched-insert import flow.

import Foundation

/// Box so concurrently-executing dispatch blocks may mutate the payload
/// (Swift 5 mode tolerates captured-var races only with warnings; be explicit).
private final class Box<T> {
    var value: T
    init(_ v: T) { value = v }
}

enum ImportPipeline {

    /// P2: Scan result with truncation info
    struct ScanResult {
        let files: [String]
        let truncated: Bool
        let scannedCount: Int
    }

    /// Recursive audio file scan (M3: skip hidden dirs without descending; S7:
    /// cap at 100k entries / 60s so a hostile root can't wedge the app)
    static func scanAudioFiles(_ root: String) -> ScanResult {
        var found: [String] = []
        let fm = FileManager.default
        let en = fm.enumerator(atPath: root)
        var scanned = 0
        let start = CFAbsoluteTimeGetCurrent()
        var truncated = false
        while let rel = en?.nextObject() as? String {
            scanned += 1
            if scanned >= 100000 || CFAbsoluteTimeGetCurrent() - start > 60.0 {
                truncated = true
                break
            }
            let full = (root as NSString).appendingPathComponent(rel)
            guard let attrs = try? fm.attributesOfItem(atPath: full) else { continue }
            if attrs[.type] as? FileAttributeType == .typeDirectory {
                // Hidden directory (.git, .Trashes, downloader caches): don't descend
                if (rel as NSString).lastPathComponent.hasPrefix(".") { en?.skipDescendants() }
                continue
            }
            if (rel as NSString).lastPathComponent.hasPrefix(".") { continue } // hidden file
            if Paths.isAudioFile(full) {
                found.append(full)
            }
        }
        return ScanResult(files: found, truncated: truncated, scannedCount: scanned)
    }

    /// S4: replace path separators AND "."/".." components with underscores —
    /// ".." in artist/album tags must never escape the library.
    private static func safePathComponent(_ s: Any?) -> String {
        guard let s = s as? String else { return "" }
        return s.components(separatedBy: "/")
            .map { ($0 == "." || $0 == "..") ? "_" : $0 }
            .joined(separator: "_")
    }

    /// Full import flow. `onMain` receives the shaped result dict.
    /// M12/Q1: termination waits on AppContext.importGroup before closing the DB.
    static func runImport(files: [String], storedLib: String, importMode: String,
                          onMain: @escaping ([String: Any]) -> Void) {
        DebugLog.file("IMPORT_PIPELINE_START count=\(files.count) library=\(storedLib) mode=\(importMode)")
        let ctx = AppContext.shared
        ctx.importTasks.increment()
        ctx.importGroup.enter()

        func finish(_ result: [String: Any]) {
            ctx.importTasks.decrement()
            ctx.importGroup.leave()
            DispatchQueue.main.async { onMain(result) }
        }

        DispatchQueue.global(qos: .userInitiated).async {
            // H4/P7: extract metadata concurrently with bounded parallelism.
            // Use a thread-safe collection instead of serial queue for better throughput.
            let extractQ = DispatchQueue(label: "fp.extract", attributes: .concurrent)
            let group = DispatchGroup()
            let lock = NSLock()
            var prepared: [(String, [String: Any]?)] = []
            var boxErrors: [[String: Any]] = []
            let maxConcurrent = ProcessInfo.processInfo.activeProcessorCount
            let semaphore = DispatchSemaphore(value: maxConcurrent)
            
            for filePath in files {
                // S3b: only audio files may enter the library — everything else is
                // skipped with a recorded error (defense in depth on the source
                // paths, which the renderer controls)
                if !Paths.isAudioFile(filePath) {
                    DebugLog.file("IMPORT_FILE_SKIP path=\(filePath) reason=not-audio")
                    boxErrors.append(["file": filePath, "error": "not an audio file"])
                    continue
                }
                semaphore.wait()
                group.enter()
                extractQ.async {
                    let meta = Metadata.extractAtPath(filePath)
                    DebugLog.file("IMPORT_METADATA path=\(filePath) success=\(meta != nil) fields=\(meta?.keys.sorted().joined(separator: ",") ?? "none")")
                    lock.lock()
                    prepared.append((filePath, meta))
                    lock.unlock()
                    semaphore.signal()
                    group.leave()
                }
            }

            group.notify(queue: .global(qos: .userInitiated)) {
                let fm = FileManager.default
                // Phase 2: copy/symlink + build track rows WITHOUT holding the DB
                // write lock (file IO is the slow part — see #3). No transaction
                // here, so main-thread writes (playStart, settings, EQ) stay fast.
                var tracksToInsert: [(data: [String: Any], wasNew: Bool)] = []
                var imported = 0
                var skipped = 0
                for (filePath, meta) in prepared {
                    guard let meta else {
                        DebugLog.file("IMPORT_FILE_FAIL path=\(filePath) reason=unreadable-audio")
                        boxErrors.append(["file": filePath, "error": "Unreadable audio file"])
                        continue
                    }
                    let baseName = (filePath as NSString).lastPathComponent
                    let artist = safePathComponent(meta["artist"])
                    let album = safePathComponent(meta["album"])
                    let albumDir = NSString.path(withComponents: [storedLib, artist, album])
                    // S4: belt-and-braces — the sanitized dir must still be inside
                    // the (standardized) library
                    if !Paths.isPathInLibrary(albumDir) {
                        DebugLog.file("IMPORT_FILE_FAIL path=\(filePath) reason=unsafe-album-path target=\(albumDir)")
                        boxErrors.append(["file": filePath, "error": "unsafe album path"])
                        continue
                    }
                    // Q5: every file op records its failure into `errors` instead
                    // of being silently dropped (UNIQUE collisions etc.)
                    if !fm.fileExists(atPath: albumDir) {
                        do {
                            try fm.createDirectory(atPath: albumDir, withIntermediateDirectories: true)
                        } catch {
                            DebugLog.file("IMPORT_FILE_FAIL path=\(filePath) reason=create-directory error=\(error.localizedDescription)")
                            boxErrors.append(["file": filePath, "error": error.localizedDescription])
                            continue
                        }
                    }
                    let targetPath = (albumDir as NSString).appendingPathComponent(baseName)
                    let exists = fm.fileExists(atPath: targetPath)
                    var createdLink = false
                    if !exists {
                        do {
                            if importMode == "symlink" {
                                try fm.createSymbolicLink(atPath: targetPath, withDestinationPath: filePath)
                                createdLink = true
                            } else {
                                try fm.copyItem(atPath: filePath, toPath: targetPath)
                            }
                        } catch {
                            DebugLog.file("IMPORT_FILE_FAIL path=\(filePath) reason=copy-or-link target=\(targetPath) error=\(error.localizedDescription)")
                            boxErrors.append(["file": filePath, "error": error.localizedDescription])
                            continue
                        }
                    }
                    // S3e: if the created (or already present) library entry is a
                    // symlink — symlink mode always, copy mode when the source was
                    // itself a symlink — record its RESOLVED target in the DB.
                    // Paths.isPathInLibrary then allows it (target matches the
                    // record) while still rejecting renderer-planted/tampered links.
                    if exists && (try? fm.attributesOfItem(atPath: targetPath))?[.type] as? FileAttributeType == .typeSymbolicLink {
                        // Re-importing after a database reset must be able to
                        // recover links created by our own symlink mode. Accept
                        // only an existing link that resolves to this exact
                        // source; a link to another file remains an error.
                        let resolved = URL(fileURLWithPath: targetPath).resolvingSymlinksInPath().path
                        let sourceResolved = URL(fileURLWithPath: filePath).resolvingSymlinksInPath().path
                        if resolved != sourceResolved {
                            DebugLog.file("IMPORT_FILE_FAIL path=\(filePath) reason=existing-symlink-points-elsewhere target=\(targetPath) resolved=\(resolved)")
                            boxErrors.append(["file": filePath, "error": "existing symlink points to a different file"])
                            continue
                        }
                        _ = Database.recordSymlink(targetPath, resolved)
                        DebugLog.file("IMPORT_FILE_REUSE_LINK source=\(filePath) target=\(targetPath)")
                    }
                    if createdLink {
                        let resolvedTarget = URL(fileURLWithPath: targetPath).resolvingSymlinksInPath().path
                        if !resolvedTarget.isEmpty {
                            _ = Database.recordSymlink(targetPath, resolvedTarget)
                        }
                    }

                    // Cover art -> <albumDir>/.covers/cover.jpg (the album's
                    // shared cover; also what resetTrackFromFile re-points to)
                    var coverPath: String?
                    if let artwork = meta["artwork"] as? Data {
                        coverPath = Metadata.writeEmbeddedCover(artwork, audioPath: targetPath)
                    }

                    var trackData = meta
                    trackData["file_path"] = targetPath
                    trackData["cover_path"] = coverPath ?? NSNull()
                    // Only a cover that actually landed on disk is "from file";
                    // an artwork write failure must not be recorded as a source.
                    trackData["cover_source"] = coverPath != nil ? "file" : NSNull()
                    // ReplayGain now comes from the file's tags (FLAC Vorbis
                    // comments / MP3 ID3 TXXX, read by Metadata); 0 is the
                    // default for files that carry none.
                    trackData["replaygain_gain"] = meta["replaygain_gain"] ?? 0
                    trackData["replaygain_peak"] = meta["replaygain_peak"] ?? 0
                    trackData.removeValue(forKey: "artwork")

                    tracksToInsert.append((trackData, !exists))
                    DebugLog.file("IMPORT_FILE_READY source=\(filePath) target=\(targetPath) existed=\(exists)")
                    if exists { skipped += 1 } else { imported += 1 }
                }

                // Phase 3: batched inserts — short transactions so the write lock
                // is never held for the whole import (main-thread writers stall
                // on busy_timeout while it is). Q5: failed inserts are counted and
                // reported instead of being ignored.
                let insertBatch = 50
                var i = 0
                while i < tracksToInsert.count {
                    let end = Swift.min(i + insertBatch, tracksToInsert.count)
                    let batch = Array(tracksToInsert[i..<end])
                    do {
                        try Database.inTracksTransaction {
                            for item in batch {
                                guard Database.insertTrack(item.data) else {
                                    let failedPath = String(describing: item.data["file_path"] ?? "?")
                                    throw Database.TransactionError.statementFailed("tracks", "insert \(failedPath)")
                                }
                            }
                        }
                        // Lyrics files are a side effect of the committed row;
                        // writing them after COMMIT means a rolled-back batch
                        // cannot leave orphan .lrc files behind.
                        for item in batch { applyLyricsBaseline(item.data) }
                    } catch {
                        // A failed row rolls the whole batch back: reporting the
                        // rows as imported while their inserts were undone was
                        // the old silent-loss path. Count only the new files in
                        // this batch as failures and keep the copied files on
                        // disk (a later re-import reuses them).
                        DebugLog.file("IMPORT_DB_BATCH_FAIL reason=\(error.localizedDescription)")
                        for item in batch {
                            if item.wasNew { imported -= 1 }
                            boxErrors.append([
                                "file": item.data["file_path"] ?? "?",
                                "error": "database insert failed",
                            ])
                        }
                    }
                    i = end
                }
                finish([
                    "imported": imported,
                    "skipped": skipped,
                    "errors": boxErrors,
                ])
                DebugLog.file("IMPORT_PIPELINE_DONE imported=\(imported) skipped=\(skipped) errors=\(boxErrors.count)")
            }
        }
    }

    /// Persist the lyrics the audio file carries as the track's baseline.
    ///
    /// Order: a `.lrc` sitting next to the audio is a file-provided baseline
    /// too and wins, then the lyrics embedded in the file are written to the
    /// host's `<stem>.<id>.lrc` slot and recorded as source "file". Online
    /// backends may only fill in when this leaves the track without lyrics.
    /// Runs after the insert because the file name carries the track id.
    private static func applyLyricsBaseline(_ td: [String: Any]) {
        guard let target = td["file_path"] as? String,
              let tid = Database.getTrackIdByPath(target) else { return }
        if let sidecar = Metadata.findSidecarLrc(target) {
            _ = Database.setTrackLrc(tid, sidecar, source: "sidecar")
            DebugLog.file("IMPORT_LYRICS_BASELINE path=\(target) source=sidecar")
            return
        }
        guard let lyrics = td["lyrics"] as? String,
              !lyrics.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let dest = Paths.autoLrcPath(audioPath: target, trackId: tid)
        guard Paths.isPathInLibrary(dest) else { return }
        do {
            try lyrics.write(to: URL(fileURLWithPath: dest), atomically: true, encoding: .utf8)
        } catch {
            DebugLog.file("IMPORT_LYRICS_FAIL path=\(target) error=\(error.localizedDescription)")
            return
        }
        _ = Database.setTrackLrc(tid, dest, source: "file")
        DebugLog.file("IMPORT_LYRICS_BASELINE path=\(target) source=file")
    }
}
