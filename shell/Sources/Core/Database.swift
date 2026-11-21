// FreePlayer shell — SQLite layer (port of electron/database.js)
// Pure Swift: sqlite3 C API, results as [String: Any]/[Any].
// P: Split into config DB (settings, symlinks) and tracks DB (tracks, playlists, history).

import Foundation
import SQLite3

/// SQLite's SQLITE_TRANSIENT destructor marker ((sqlite3_destructor_type)-1) —
/// not exposed as a macro through the Swift module, re-created explicitly.
private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// Database facade. All functions are null-safe against a closed DB so a
/// background import thread can never crash into a closed connection.
enum Database {
    private(set) static var isOpen = false

    // MARK: - dual database state
    // Config DB: settings, imported_symlinks (lives in Application Support)
    private static var gDb: OpaquePointer?
    private static var gDbPath: String?
    // Tracks DB: tracks, playlists, playlist_tracks, play_history (lives in library root)
    private static var gTracksDb: OpaquePointer?
    private static var gTracksDbPath: String?

    /// Serialises every read and write of the two static handles above.
    ///
    /// Invariant: a handle is only dereferenced while this lock is held. The
    /// run* helpers (runQueryOn/runExecOn callers) take it themselves, and the
    /// few functions that prepare/step statements directly on a handle —
    /// createPlaylist, insertPlaylistTracks, resetDatabase, startPlaySession —
    /// hold it across their whole body too.
    ///
    /// They are plain statics mutated by open/close/switchTracksDb while bridge
    /// handlers run on DispatchQueue.global: a thread could capture a handle in
    /// runQueryOn/runExecOn and then prepare a statement on a connection that
    /// close() had already freed (use-after-free), and Swift static access was
    /// itself an unsynchronised data race. Recursive so a query issued from
    /// inside another locked section (e.g. migrateToSplitDb calling back into
    /// runTracks*, or insertPlaylistTracks finishing with runTracksExec) does
    /// not deadlock.
    private static let dbLock = NSRecursiveLock()

    // MARK: - row helpers

    private static func colValue(_ stmt: OpaquePointer, _ i: Int32) -> Any {
        switch sqlite3_column_type(stmt, i) {
        case SQLITE_INTEGER:
            return NSNumber(value: sqlite3_column_int64(stmt, i))
        case SQLITE_FLOAT:
            return NSNumber(value: sqlite3_column_double(stmt, i))
        case SQLITE_TEXT:
            guard let t = sqlite3_column_text(stmt, i) else { return NSNull() }
            // Q4: invalid UTF-8 must not DROP the column (String(data:encoding:)
            // returns nil on bad bytes, and dict[key]=nil removes the key) —
            // fall back to a lossy conversion so the row keeps its value
            let len = Int(sqlite3_column_bytes(stmt, i))
            let data = Data(bytes: t, count: len)
            if let s = String(data: data, encoding: .utf8) { return s }
            if let s = String(data: data, encoding: .isoLatin1) { return s }
            return NSNull()
        default:
            return NSNull()
        }
    }

    private static func rowToDict(_ stmt: OpaquePointer) -> [String: Any] {
        let n = sqlite3_column_count(stmt)
        var d = [String: Any](minimumCapacity: Int(n))
        for i in 0..<n {
            let key = String(cString: sqlite3_column_name(stmt, i))
            d[key] = colValue(stmt, i)
        }
        return d
    }

    private static func bindParam(_ stmt: OpaquePointer, _ i: Int32, _ p: Any) {
        if let num = p as? NSNumber {
            // M4: bind by type — binding everything as double truncates int64 > 2^53.
            //
            // CFNumberIsFloatType is the correct discriminator. The previous
            // check compared CFNumberGetType against .doubleType/.floatType,
            // but a Double built by NSNumber(value:) reports .float64Type (raw
            // 6), so EVERY fractional value was bound with int64Value and
            // silently truncated: a measured -17.84 LUFS was stored as -17, and
            // a 0.93 sample peak as 0. Durations, ReplayGain gains and the
            // dynamic-volume measurements all lost their fraction this way.
            if CFNumberIsFloatType(num) {
                sqlite3_bind_double(stmt, i, num.doubleValue)
            } else {
                sqlite3_bind_int64(stmt, i, num.int64Value)
            }
        } else if p is NSNull {
            sqlite3_bind_null(stmt, i)
        } else {
            let s = "\(p)"
            sqlite3_bind_text(stmt, i, (s as NSString).utf8String, -1, SQLITE_TRANSIENT)
        }
    }

    /// Execute a query on a specific database handle.
    private static func runQueryOn(_ db: OpaquePointer?, _ sql: String, _ params: [Any]) -> [[String: Any]] {
        guard let db else { return [] }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK {
            NSLog("[db] prepare failed: %s | %@", sqlite3_errmsg(db), sql)
            return []
        }
        defer { sqlite3_finalize(stmt) }
        for (i, p) in params.enumerated() {
            bindParam(stmt!, Int32(i) + 1, p)
        }
        var rows: [[String: Any]] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            rows.append(rowToDict(stmt!))
        }
        return rows
    }

    @discardableResult
    private static func runExecOn(_ db: OpaquePointer?, _ sql: String, _ params: [Any]) -> Bool {
        guard let db else { return false }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK {
            NSLog("[db] exec prepare failed: %s", sqlite3_errmsg(db))
            return false
        }
        defer { sqlite3_finalize(stmt) }
        for (i, p) in params.enumerated() {
            bindParam(stmt!, Int32(i) + 1, p)
        }
        return sqlite3_step(stmt) == SQLITE_DONE
    }

    // Config DB query/exec (settings, symlinks)
    private static func runQuery(_ sql: String, _ params: [Any]) -> [[String: Any]] {
        dbLock.lock()
        defer { dbLock.unlock() }
        return runQueryOn(gDb, sql, params)
    }

    @discardableResult
    private static func runExec(_ sql: String, _ params: [Any]) -> Bool {
        dbLock.lock()
        defer { dbLock.unlock() }
        return runExecOn(gDb, sql, params)
    }

    // Tracks DB query/exec (tracks, playlists, history)
    private static func runTracksQuery(_ sql: String, _ params: [Any]) -> [[String: Any]] {
        dbLock.lock()
        defer { dbLock.unlock() }
        return runQueryOn(gTracksDb, sql, params)
    }

    @discardableResult
    private static func runTracksExec(_ sql: String, _ params: [Any]) -> Bool {
        dbLock.lock()
        defer { dbLock.unlock() }
        return runExecOn(gTracksDb, sql, params)
    }

    // MARK: - lifecycle

    static func defaultDbPath() -> String {
        // S12: FP_DB env override is a dev-binary convenience — a bundled release
        // must never point at an attacker/repo-controlled database path.
        // P3: Strengthened check — verify bundle is in a legitimate location.
        if let env = ProcessInfo.processInfo.environment["FP_DB"], !env.isEmpty {
            let bundlePath = Bundle.main.bundlePath
            let isDevBinary = bundlePath.contains("/DerivedData/")
                || bundlePath.hasPrefix("/tmp/")
                || bundlePath.hasPrefix("/var/")
                || bundlePath.contains("/Build/Products/")
            // Also allow if not inside a .app bundle (command-line tools)
            let isAppBundle = bundlePath.hasSuffix(".app")
            if isDevBinary || !isAppBundle {
                NSLog("[db] FP_DB override: %@", env)
                return env
            }
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return support.appendingPathComponent("freeplayer/freeplayer.db").path
    }

    /// P: Tracks DB path — stored in library root as tracks.db
    static func defaultTracksDbPath() -> String {
        guard let libDir = getSetting("library_dir", nil) as? String, !libDir.isEmpty else {
            // Fallback: same location as config DB
            return (defaultDbPath() as NSString).deletingLastPathComponent + "/tracks.db"
        }
        return (libDir as NSString).appendingPathComponent("tracks.db")
    }

    @discardableResult
    static func open(_ path: String) -> Bool {
        dbLock.lock()
        defer { dbLock.unlock() }
        gDbPath = path
        // sqlite3 creates the file but not its parent directory
        try? FileManager.default.createDirectory(
            atPath: (path as NSString).deletingLastPathComponent,
            withIntermediateDirectories: true)
        var db: OpaquePointer?
        if sqlite3_open_v2(path, &db,
                           SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                           nil) != SQLITE_OK {
            NSLog("[db] open failed: %s", sqlite3_errmsg(db))
            return false
        }
        gDb = db
        isOpen = true
        // M11: check PRAGMA results; synchronous=NORMAL is safe under WAL and
        // avoids one fsync per commit; busy_timeout keeps concurrent threads sane
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, "PRAGMA journal_mode=WAL;", nil, nil, &err) != SQLITE_OK {
            NSLog("[db] WAL pragma failed: %s", err.map { String(cString: $0) } ?? "?")
            if let err { sqlite3_free(err) }
        }
        _ = sqlite3_exec(db, "PRAGMA synchronous=NORMAL;", nil, nil, nil)
        _ = sqlite3_exec(db, "PRAGMA busy_timeout=5000;", nil, nil, nil)
        _ = sqlite3_exec(db, "PRAGMA foreign_keys=ON;", nil, nil, nil)
        // Config DB schema: only settings and symlinks
        let configSchema = """
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS imported_symlinks (
         lib_path TEXT PRIMARY KEY, target TEXT NOT NULL);
        """
        if sqlite3_exec(db, configSchema, nil, nil, &err) != SQLITE_OK {
            NSLog("[db] config schema failed: %s", err.map { String(cString: $0) } ?? "?")
            if let err { sqlite3_free(err) }
        }
        NSLog("[db] config open ok: %@", path)
        return true
    }

    /// P: Open the tracks database in the library root.
    @discardableResult
    static func openTracksDb(_ path: String) -> Bool {
        dbLock.lock()
        defer { dbLock.unlock() }
        gTracksDbPath = path
        try? FileManager.default.createDirectory(
            atPath: (path as NSString).deletingLastPathComponent,
            withIntermediateDirectories: true)
        var db: OpaquePointer?
        if sqlite3_open_v2(path, &db,
                           SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                           nil) != SQLITE_OK {
            NSLog("[db] tracks open failed: %s", sqlite3_errmsg(db))
            return false
        }
        gTracksDb = db
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, "PRAGMA journal_mode=WAL;", nil, nil, &err) != SQLITE_OK {
            NSLog("[db] tracks WAL failed: %s", err.map { String(cString: $0) } ?? "?")
            if let err { sqlite3_free(err) }
        }
        _ = sqlite3_exec(db, "PRAGMA synchronous=NORMAL;", nil, nil, nil)
        _ = sqlite3_exec(db, "PRAGMA busy_timeout=5000;", nil, nil, nil)
        _ = sqlite3_exec(db, "PRAGMA foreign_keys=ON;", nil, nil, nil)
        // Tracks DB schema
        let tracksSchema = """
        CREATE TABLE IF NOT EXISTS tracks (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         title TEXT NOT NULL, artist TEXT DEFAULT 'Unknown Artist',
         album TEXT DEFAULT 'Unknown Album', track_number INTEGER, disc_number INTEGER,
         genre TEXT, year INTEGER, duration REAL NOT NULL DEFAULT 0,
         file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER DEFAULT 0,
         file_format TEXT, bitrate INTEGER, sample_rate INTEGER, channels INTEGER,
         cover_path TEXT, replaygain_gain REAL DEFAULT 0, replaygain_peak REAL DEFAULT 0,
         loudness_lufs REAL, loudness_peak REAL,
         loudness_failed INTEGER DEFAULT 0, loudness_measured_at DATETIME,
         meta_source TEXT, cover_source TEXT, lyrics_source TEXT,
         imported_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS play_history (
         id INTEGER PRIMARY KEY AUTOINCREMENT, track_id INTEGER NOT NULL,
         started_at DATETIME NOT NULL, ended_at DATETIME,
         duration_seconds REAL DEFAULT 0, play_percentage REAL DEFAULT 0,
         FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS playlists (
         id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT,
         created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS playlist_tracks (
         id INTEGER PRIMARY KEY AUTOINCREMENT, playlist_id INTEGER NOT NULL, track_id INTEGER NOT NULL,
         position INTEGER NOT NULL DEFAULT 0, added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
         FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
         FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE,
         UNIQUE(playlist_id, track_id));
        CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
        CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
        CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
        CREATE INDEX IF NOT EXISTS idx_tracks_imported_at ON tracks(imported_at);
        CREATE INDEX IF NOT EXISTS idx_tracks_file_path ON tracks(file_path);
        CREATE INDEX IF NOT EXISTS idx_tracks_cover_path ON tracks(cover_path);
        CREATE INDEX IF NOT EXISTS idx_play_history_track ON play_history(track_id);
        CREATE INDEX IF NOT EXISTS idx_play_history_started ON play_history(started_at);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist ON playlist_tracks(playlist_id);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);
        CREATE INDEX IF NOT EXISTS idx_playlist_tracks_composite ON playlist_tracks(playlist_id, position);
        CREATE INDEX IF NOT EXISTS idx_tracks_artist_album ON tracks(artist, album);
        CREATE INDEX IF NOT EXISTS idx_tracks_year ON tracks(year) WHERE year IS NOT NULL;
        """
        if sqlite3_exec(db, tracksSchema, nil, nil, &err) != SQLITE_OK {
            NSLog("[db] tracks schema failed: %s", err.map { String(cString: $0) } ?? "?")
            if let err { sqlite3_free(err) }
        }
        // Migrations
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN replaygain_gain REAL DEFAULT 0", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN replaygain_peak REAL DEFAULT 0", nil, nil, nil)
        // Dynamic volume (features/playback/loudness.js + Core/Loudness.swift):
        // every track is measured once with BS.1770-style integrated loudness.
        // `loudness_lufs` NULL = not measured yet; `loudness_failed` stops a
        // file the decoder cannot read (OGG/Opus, damaged files) from being
        // retried forever. `loudness_peak` is the linear sample peak, used to
        // avoid pushing a track into clipping on the way to the target.
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN loudness_lufs REAL", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN loudness_peak REAL", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN loudness_failed INTEGER DEFAULT 0", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN loudness_measured_at DATETIME", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN lrc_path TEXT", nil, nil, nil)
        // Provenance of the track's metadata: 'file' when the audio file itself
        // carried the value, 'filename' when it was derived from the file name,
        // 'sidecar' for a .lrc next to the audio, 'plugin' for an online
        // fill-in and 'user' for a manual edit. NULL = not recorded yet.
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN meta_source TEXT", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN cover_source TEXT", nil, nil, nil)
        _ = sqlite3_exec(db, "ALTER TABLE tracks ADD COLUMN lyrics_source TEXT", nil, nil, nil)
        NSLog("[db] tracks open ok: %@", path)
        return true
    }

    /// Repoint the tracks DB at `libraryDir` after the library location is
    /// chosen or changed at runtime. Launch opens the DB once from
    /// `defaultTracksDbPath()`, which falls back to Application Support when
    /// `library_dir` is not set yet — so without this, a first-run onboarding
    /// session imported into the fallback DB while the next launch opened
    /// `<library>/tracks.db` and the tracks looked lost.
    static func switchTracksDb(libraryDir: String) {
        guard !libraryDir.isEmpty else { return }
        dbLock.lock()
        defer { dbLock.unlock() }
        let path = (libraryDir as NSString).appendingPathComponent("tracks.db")
        if gTracksDb != nil, gTracksDbPath == path { return }
        if let old = gTracksDb {
            var tries = 0
            while sqlite3_close(old) == SQLITE_BUSY, tries < 50 {
                tries += 1
                usleep(100_000)
            }
            gTracksDb = nil
            gTracksDbPath = nil
        }
        _ = openTracksDb(path)
        migrateToSplitDb()
    }

    /// P: Migrate tracks data from the pre-split single config DB into the tracks DB.
    ///
    /// The split shipped without a call site, and the original migration bailed
    /// whenever the tracks file already existed — but openTracksDb creates it
    /// empty at every launch, so pre-split libraries showed 0 tracks forever.
    /// This version runs AFTER openTracksDb, checks whether the legacy config DB
    /// still holds track rows AND the tracks DB is empty, then copies the four
    /// tracks-related tables across (column order is identical in both schemas).
    ///
    /// One-shot and atomic: a successful (or unnecessary) migration records a
    /// marker in the config DB, so a later `resetDatabase` cannot be undone by
    /// the migration copying the legacy rows back on the next launch. The copy
    /// itself runs in a single transaction and rolls back as a unit.
    static let splitMigrationDoneKey = "db.split_migration_done"

    static func migrateToSplitDb() {
        // Registered before the DB lock so it runs after the lock is released,
        // and on every early return as well: a migrated legacy history must be
        // clamped in the same launch, and a marker-set launch may still have
        // rows written by a pre-clamp build.
        defer { normalizePlayHistoryDurations() }
        guard let oldDbPath = gDbPath, let dest = gTracksDb else { return }
        dbLock.lock()
        defer { dbLock.unlock() }

        if getSetting(splitMigrationDoneKey, nil) == "1" { return }

        // Legacy source: the config DB may still carry the pre-split tables.
        var old: OpaquePointer?
        guard sqlite3_open_v2(oldDbPath, &old, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { return }
        defer { sqlite3_close(old) }

        // Does the legacy DB hold any tracks at all?
        var countStmt: OpaquePointer?
        var legacyCount: Int64 = 0
        if sqlite3_prepare_v2(old, "SELECT COUNT(*) FROM tracks", -1, &countStmt, nil) == SQLITE_OK {
            if sqlite3_step(countStmt) == SQLITE_ROW { legacyCount = sqlite3_column_int64(countStmt, 0) }
            sqlite3_finalize(countStmt)
        }
        // Nothing to migrate. Do NOT set the marker: a user who downgrades
        // (writing a legacy DB again) must still get their library across.
        guard legacyCount > 0 else { return }

        // Already migrated (tracks DB already has rows)? Remember it, so the
        // reset path never re-imports the old rows.
        var destCount: Int64 = 0
        var dStmt: OpaquePointer?
        if sqlite3_prepare_v2(dest, "SELECT COUNT(*) FROM tracks", -1, &dStmt, nil) == SQLITE_OK {
            if sqlite3_step(dStmt) == SQLITE_ROW { destCount = sqlite3_column_int64(dStmt, 0) }
            sqlite3_finalize(dStmt)
        }
        if destCount > 0 {
            _ = setSetting(splitMigrationDoneKey, "1")
            return
        }

        // Attach the legacy DB read-only to this connection for cross-db SELECT.
        var attachStmt: OpaquePointer?
        guard sqlite3_prepare_v2(dest, "ATTACH DATABASE ? AS legacy", -1, &attachStmt, nil) == SQLITE_OK else {
            NSLog("[db] migration: ATTACH prepare failed")
            return
        }
        sqlite3_bind_text(attachStmt, 1, oldDbPath, -1, SQLITE_TRANSIENT)
        let attachRC = sqlite3_step(attachStmt)
        sqlite3_finalize(attachStmt)
        guard attachRC == SQLITE_DONE else {
            NSLog("[db] migration: ATTACH failed")
            return
        }
        defer { _ = sqlite3_exec(dest, "DETACH DATABASE legacy", nil, nil, nil) }

        NSLog("[db] migrating %lld legacy tracks to split tracks DB", legacyCount)
        // Copy with FKs off so table order does not matter; restore afterwards.
        _ = sqlite3_exec(dest, "PRAGMA foreign_keys=OFF", nil, nil, nil)
        defer { _ = sqlite3_exec(dest, "PRAGMA foreign_keys=ON", nil, nil, nil) }

        let tables = ["tracks", "playlists", "playlist_tracks", "play_history"]
        var migrated = true
        do {
            try inTracksTransaction {
                for table in tables {
                    // Copy the columns BOTH schemas have. A bare `SELECT *` only
                    // works while the two are column-for-column identical: the
                    // moment this build adds a column (lrc_path, then the
                    // *_source trio) a legacy file written by an older version
                    // has fewer values than the destination has columns, the
                    // INSERT fails, and the migration silently copies NOTHING.
                    let columns = sharedColumns(table, dest: dest)
                    guard !columns.isEmpty else {
                        NSLog("[db] migration skipped %@: no shared columns", table)
                        continue
                    }
                    let list = columns.joined(separator: ", ")
                    let sql = "INSERT INTO main.\(table) (\(list)) SELECT \(list) FROM legacy.\(table)"
                    var err: UnsafeMutablePointer<CChar>?
                    let rc = sqlite3_exec(dest, sql, nil, nil, &err)
                    if rc != SQLITE_OK {
                        let message = err.map { String(cString: $0) } ?? "?"
                        if let err { sqlite3_free(err) }
                        NSLog("[db] migration copy failed for %@: %@", table, message)
                        throw TransactionError.statementFailed("tracks", "migrate \(table)")
                    }
                }
                // Keep AUTOINCREMENT sequences above the copied ids so future
                // inserts (which pass NULL rowids) never collide with them.
                for table in tables {
                    let seqSQL = "DELETE FROM main.sqlite_sequence WHERE name = '\(table)';"
                        + " INSERT INTO main.sqlite_sequence(name, seq)"
                        + " SELECT '\(table)', COALESCE(MAX(id), 0) FROM main.\(table);"
                    var err: UnsafeMutablePointer<CChar>?
                    let rc = sqlite3_exec(dest, seqSQL, nil, nil, &err)
                    if rc != SQLITE_OK {
                        let message = err.map { String(cString: $0) } ?? "?"
                        if let err { sqlite3_free(err) }
                        NSLog("[db] migration sequence failed for %@: %@", table, message)
                        throw TransactionError.statementFailed("tracks", "migrate sequence \(table)")
                    }
                }
            }
        } catch {
            migrated = false
            NSLog("[db] migration rolled back: %@", error.localizedDescription)
        }

        guard migrated else { return }
        _ = setSetting(splitMigrationDoneKey, "1")
        NSLog("[db] migration complete")
    }

    /// One-shot repair for listening time recorded before the clamp existed.
    ///
    /// `playedMs` is real listening time accumulated across seeks, so a session
    /// can exceed the file length (seek back, listen again). That inflated the
    /// total time and any Play Time ranking. New sessions are clamped in
    /// `endPlaySession`; this repairs the rows already in the database.
    ///
    /// The marker keeps a 100k-row scan off every launch. A failed update does
    /// not set it, so the next launch retries.
    static let playHistoryClampedKey = "db.play_history_duration_clamped"

    static func normalizePlayHistoryDurations() {
        dbLock.lock(); defer { dbLock.unlock() }
        guard gTracksDb != nil else { return }
        if getSetting(playHistoryClampedKey, nil) == "1" { return }
        do {
            try inTracksTransaction {
                let sql = """
                    UPDATE play_history
                    SET duration_seconds = (
                        SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id
                    )
                    WHERE duration_seconds > (
                        SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id
                    )
                    AND (SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id) > 0
                    """
                guard runTracksExec(sql, []) else {
                    throw TransactionError.statementFailed("tracks", "normalize play_history")
                }
            }
        } catch {
            NSLog("[db] play history normalization failed: %@", error.localizedDescription)
            return
        }
        _ = setSetting(playHistoryClampedKey, "1")
    }

    /// Column names present in both `main.<table>` and the attached
    /// `legacy.<table>`, in destination order. Used by migrateToSplitDb so the
    /// copy never depends on the two schemas being identical.
    private static func sharedColumns(_ table: String, dest: OpaquePointer?) -> [String] {
        func columnNames(_ pragma: String) -> [String] {
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(dest, pragma, -1, &stmt, nil) == SQLITE_OK else { return [] }
            defer { sqlite3_finalize(stmt) }
            var names: [String] = []
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let name = sqlite3_column_text(stmt, 1) {
                    names.append(String(cString: name))
                }
            }
            return names
        }
        let legacy = Set(columnNames("PRAGMA legacy.table_info(\(table))"))
        return columnNames("PRAGMA main.table_info(\(table))").filter { legacy.contains($0) }
    }

    static func close() {
        dbLock.lock()
        defer { dbLock.unlock() }
        guard let db = gDb else { return }
        // NEW-6: a still-running statement (import tail) makes sqlite3_close return
        // BUSY — retry briefly instead of dropping the connection mid-insert
        var tries = 0
        while sqlite3_close(db) == SQLITE_BUSY, tries < 50 {
            tries += 1
            usleep(100_000) // 100ms
        }
        gDb = nil
        isOpen = false
        // Also close tracks DB
        if let tracksDb = gTracksDb {
            var t = 0
            while sqlite3_close(tracksDb) == SQLITE_BUSY, t < 50 {
                t += 1
                usleep(100_000)
            }
            gTracksDb = nil
        }
        NSLog("[db] closed (config + tracks)")
    }

    // MARK: - settings (config DB)

    static func getSetting(_ key: String, _ defaultValue: String?) -> String? {
        let rows = runQuery("SELECT value FROM settings WHERE key = ?", [key])
        guard let v = rows.first?["value"], !(v is NSNull) else { return defaultValue }
        return v as? String
    }

    @discardableResult
    static func setSetting(_ key: String, _ value: String?) -> Bool {
        guard let value else { return runExec("DELETE FROM settings WHERE key = ?", [key]) }
        return runExec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [key, value])
    }

    // MARK: - imported_symlinks (config DB)

    static func symlinkTarget(_ libPath: String) -> String? {
        let rows = runQuery("SELECT target FROM imported_symlinks WHERE lib_path = ?", [libPath])
        guard let v = rows.first?["target"], !(v is NSNull) else { return nil }
        return v as? String
    }

    @discardableResult
    static func recordSymlink(_ libPath: String, _ target: String) -> Bool {
        runExec("INSERT OR REPLACE INTO imported_symlinks (lib_path, target) VALUES (?, ?)", [libPath, target])
    }

    // MARK: - tracks (tracks DB)

    static func getAllTracks(_ search: String, _ sortBy: String, _ sortDir: String) -> [[String: Any]] {
        let allowed = ["title", "artist", "album", "duration", "imported_at", "year"]
        let b = allowed.contains(sortBy) ? sortBy : "imported_at"
        let d = sortDir == "ASC" ? "ASC" : "DESC"
        var sql = "SELECT * FROM tracks"
        var params: [Any] = []
        if !search.isEmpty {
            sql += " WHERE title LIKE ? OR artist LIKE ? OR album LIKE ?"
            let term = "%\(search)%"
            params = [term, term, term]
        }
        sql += " ORDER BY \(b) \(d)"
        return runTracksQuery(sql, params)
    }

    static func getTrackById(_ id: Int64) -> Any? {
        let rows = runTracksQuery("SELECT * FROM tracks WHERE id = ?", [NSNumber(value: id)])
        return rows.first ?? NSNull()
    }

    @discardableResult
    static func insertTrack(_ t: [String: Any]) -> Bool {
        runTracksExec(
            "INSERT INTO tracks (title, artist, album, track_number, disc_number, genre, year,"
            + " duration, file_path, file_name, file_size, file_format, bitrate, sample_rate,"
            + " channels, cover_path, replaygain_gain, replaygain_peak, meta_source, cover_source)"
            + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            + " ON CONFLICT(file_path) DO UPDATE SET"
            // A manual edit (meta_source='user') owns the descriptive fields:
            // re-importing the file must not silently revert a title/artist the
            // user typed. Technical facts (duration, bitrate, format, …) still
            // follow the file, because those are read from the file itself.
            + " title = CASE WHEN tracks.meta_source = 'user' THEN tracks.title ELSE excluded.title END,"
            + " artist = CASE WHEN tracks.meta_source = 'user' THEN tracks.artist ELSE excluded.artist END,"
            + " album = CASE WHEN tracks.meta_source = 'user' THEN tracks.album ELSE excluded.album END,"
            + " track_number = CASE WHEN tracks.meta_source = 'user' THEN tracks.track_number ELSE excluded.track_number END,"
            + " disc_number = CASE WHEN tracks.meta_source = 'user' THEN tracks.disc_number ELSE excluded.disc_number END,"
            + " genre = CASE WHEN tracks.meta_source = 'user' THEN tracks.genre ELSE excluded.genre END,"
            + " year = CASE WHEN tracks.meta_source = 'user' THEN tracks.year ELSE excluded.year END,"
            + " duration = excluded.duration,"
            + " file_name = excluded.file_name, file_size = excluded.file_size,"
            + " file_format = excluded.file_format, bitrate = excluded.bitrate,"
            + " sample_rate = excluded.sample_rate, channels = excluded.channels,"
            // A re-import that finds no artwork in the file keeps the cover an
            // online fill-in stored earlier: the file is the baseline, but it
            // only replaces a value it actually has something to say about.
            + " cover_path = COALESCE(excluded.cover_path, tracks.cover_path),"
            + " cover_source = COALESCE(excluded.cover_source, tracks.cover_source),"
            // Keep the provenance flag too: without this the next re-import
            // would no longer know the row was hand-edited.
            + " meta_source = CASE WHEN tracks.meta_source = 'user' THEN 'user' ELSE excluded.meta_source END,"
            + " replaygain_gain = excluded.replaygain_gain, replaygain_peak = excluded.replaygain_peak,"
            // A measurement belongs to the bytes that were measured. Re-importing
            // the same file (same size) keeps it, so a library-wide re-import
            // does not throw away the analysis; a changed file drops it and the
            // background sweep measures the new bytes on its next pass.
            + " loudness_lufs = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_lufs ELSE NULL END,"
            + " loudness_peak = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_peak ELSE NULL END,"
            + " loudness_failed = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_failed ELSE 0 END,"
            + " loudness_measured_at = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_measured_at ELSE NULL END,"
            + " updated_at = CURRENT_TIMESTAMP",
            [t["title"] ?? "", t["artist"] ?? "Unknown Artist", t["album"] ?? "Unknown Album",
             t["track_number"] ?? NSNull(), t["disc_number"] ?? NSNull(),
             t["genre"] ?? NSNull(), t["year"] ?? NSNull(),
             t["duration"] ?? 0, t["file_path"] ?? "", t["file_name"] ?? "",
             t["file_size"] ?? 0, t["file_format"] ?? NSNull(),
             t["bitrate"] ?? NSNull(), t["sample_rate"] ?? NSNull(),
             t["channels"] ?? NSNull(), t["cover_path"] ?? NSNull(),
             t["replaygain_gain"] ?? 0, t["replaygain_peak"] ?? 0,
             t["meta_source"] ?? NSNull(), t["cover_source"] ?? NSNull()])
    }

    /// Row id for an imported file path, for post-insert work (lyrics
    /// materialization) that needs the id the insert just assigned.
    static func getTrackIdByPath(_ path: String) -> Int64? {
        let rows = runTracksQuery("SELECT id FROM tracks WHERE file_path = ?", [path])
        guard let v = rows.first?["id"], !(v is NSNull) else { return nil }
        return (v as? NSNumber)?.int64Value
    }

    /// Columns `updateTrack` may write. The field dictionary arrives over the
    /// renderer bridge, so its KEYS are untrusted input that used to be
    /// interpolated straight into the UPDATE statement (`{"a = 1, title": "x"}`
    /// → arbitrary SQL expressions/subqueries). Allowlist both the injection
    /// sink and the columns the UI is meant to edit; mirrors the plugin api's
    /// UPDATE_WHITELIST in src/plugins/api.js. `meta_source` is the provenance
    /// stamp (user / plugin) written alongside a metadata edit.
    private static let updatableTrackColumns: Set<String> = [
        "title", "artist", "album", "genre", "year",
        "track_number", "disc_number", "meta_source",
    ]

    @discardableResult
    static func updateTrack(_ id: Int64, _ fields: [String: Any]) -> Bool {
        var sets: [String] = []
        var vals: [Any] = []
        for (k, v) in fields {
            guard updatableTrackColumns.contains(k) else { continue }
            sets.append("\(k) = ?")
            vals.append(v)
        }
        guard !sets.isEmpty else { return false }
        sets.append("updated_at = CURRENT_TIMESTAMP")
        vals.append(NSNumber(value: id))
        return runTracksExec("UPDATE tracks SET \(sets.joined(separator: ", ")) WHERE id = ?", vals)
    }

    @discardableResult
    static func deleteTrack(_ id: Int64) -> Bool {
        runTracksExec("DELETE FROM tracks WHERE id = ?", [NSNumber(value: id)])
    }

    static func getTrackCount() -> Int64 {
        let rows = runTracksQuery("SELECT COUNT(*) AS c FROM tracks", [])
        return (rows.first?["c"] as? NSNumber)?.int64Value ?? 0
    }

    static func getTotalDuration() -> Double {
        let rows = runTracksQuery("SELECT COALESCE(SUM(duration), 0) AS d FROM tracks", [])
        return (rows.first?["d"] as? NSNumber)?.doubleValue ?? 0
    }

    // MARK: - loudness (tracks DB)
    //
    // Dynamic volume: `Core/Loudness.swift` decodes each track once and writes
    // the BS.1770 integrated loudness here. Nothing else writes these columns.
    // A NULL `loudness_lufs` means "not measured"; `loudness_failed` means "the
    // decoder rejected this file", which keeps the background sweep from
    // retrying a track forever.

    /// Store one real measurement. Rejects non-finite values so a broken decode
    /// can never poison the gain calculation.
    @discardableResult
    static func setTrackLoudness(_ id: Int64, _ lufs: Double, _ peak: Double) -> Bool {
        guard id > 0, lufs.isFinite, peak.isFinite else { return false }
        return runTracksExec(
            "UPDATE tracks SET loudness_lufs = ?, loudness_peak = ?, loudness_failed = 0,"
            + " loudness_measured_at = datetime('now') WHERE id = ?",
            [NSNumber(value: lufs), NSNumber(value: peak), NSNumber(value: id)])
    }

    /// Record that a file could not be measured (unsupported container, damaged
    /// stream). The track stays playable on its ReplayGain tag; the sweep skips
    /// it until `resetLoudnessFailures()` clears the flag.
    @discardableResult
    static func markTrackLoudnessFailed(_ id: Int64) -> Bool {
        guard id > 0 else { return false }
        return runTracksExec(
            "UPDATE tracks SET loudness_failed = 1 WHERE id = ? AND loudness_lufs IS NULL",
            [NSNumber(value: id)])
    }

    /// Tracks the sweep still has work for, oldest first.
    static func pendingLoudnessTracks(_ limit: Int) -> [[String: Any]] {
        let capped = Swift.min(Swift.max(limit, 1), 50)
        return runTracksQuery(
            "SELECT id, file_path FROM tracks"
            + " WHERE loudness_lufs IS NULL AND COALESCE(loudness_failed, 0) = 0"
            + " ORDER BY id LIMIT ?",
            [NSNumber(value: capped)])
    }

    /// One track's pending row, for measuring the track the user just started
    /// first (the sweep is otherwise ordered by id).
    static func pendingLoudnessTrack(_ id: Int64) -> [String: Any]? {
        guard id > 0 else { return nil }
        return runTracksQuery(
            "SELECT id, file_path FROM tracks"
            + " WHERE id = ? AND loudness_lufs IS NULL"
            + " AND COALESCE(loudness_failed, 0) = 0 LIMIT 1",
            [NSNumber(value: id)]).first
    }

    /// Coverage counters for the settings page and the sweep loop.
    static func loudnessStatus() -> [String: Any] {
        let rows = runTracksQuery("""
            SELECT COUNT(*) AS total,
                   COALESCE(SUM(CASE WHEN loudness_lufs IS NOT NULL THEN 1 ELSE 0 END), 0) AS measured,
                   COALESCE(SUM(CASE WHEN loudness_lufs IS NULL
                                     AND COALESCE(loudness_failed, 0) = 0 THEN 1 ELSE 0 END), 0) AS pending,
                   COALESCE(SUM(CASE WHEN loudness_lufs IS NULL
                                     AND COALESCE(loudness_failed, 0) = 1 THEN 1 ELSE 0 END), 0) AS failed
            FROM tracks
            """, [])
        let row = rows.first ?? [:]
        return [
            "total": row["total"] ?? NSNumber(value: 0),
            "measured": row["measured"] ?? NSNumber(value: 0),
            "pending": row["pending"] ?? NSNumber(value: 0),
            "failed": row["failed"] ?? NSNumber(value: 0),
        ]
    }

    /// Clear the "decoder rejected it" flag so an explicit "Analyze now" retries
    /// those tracks (a later macOS can decode a container an older one could not).
    @discardableResult
    static func resetLoudnessFailures() -> Bool {
        runTracksExec(
            "UPDATE tracks SET loudness_failed = 0 WHERE loudness_lufs IS NULL AND loudness_failed = 1",
            [])
    }

    // MARK: - play_history (tracks DB)

    @discardableResult
    static func playStart(_ trackId: Int64) -> Bool {
        runTracksExec("INSERT INTO play_history (track_id, started_at) VALUES (?, datetime('now'))",
                [NSNumber(value: trackId)])
    }

    @discardableResult
    static func playEnd(_ historyId: Int64, _ duration: Double, _ percentage: Double) -> Bool {
        // Kept for older call sites/tests; the live path is endPlaySession.
        endPlaySession(historyId, duration, percentage)
    }

    static func getPlayHistory(_ limit: Int) -> [[String: Any]] {
        runTracksQuery("SELECT ph.*, t.title, t.artist, t.album, t.file_path, t.cover_path"
                 + " FROM play_history ph JOIN tracks t ON ph.track_id = t.id"
                 + " ORDER BY ph.started_at DESC LIMIT ?", [NSNumber(value: limit)])
    }

    static func getStats() -> [String: Any] {
        var d: [String: Any] = [:]
        let r1 = runTracksQuery("SELECT COUNT(*) AS c FROM tracks", [])
        d["totalTracks"] = r1.first?["c"] ?? 0
        let r2 = runTracksQuery("SELECT COALESCE(SUM(duration), 0) AS d FROM tracks", [])
        d["totalDuration"] = r2.first?["d"] ?? 0
        let r3 = runTracksQuery("SELECT COUNT(*) AS c FROM play_history", [])
        d["totalPlays"] = r3.first?["c"] ?? 0
        let r4 = runTracksQuery("SELECT COUNT(DISTINCT track_id) AS c FROM play_history", [])
        d["uniqueTracks"] = r4.first?["c"] ?? 0
        return d
    }

    // MARK: - playlists (tracks DB)

    /// Inserts the playlist and returns its new rowid (0 on failure).
    ///
    /// Must not return the exec success flag: the bridge wrapped that Bool in
    /// NSNumber, which serialises as JSON `true`, and the renderer read it as
    /// `lastInsertRowid` — so `true` became rowid 1 and every track of a newly
    /// created playlist was appended to playlist 1 (or lost on an FK failure).
    static func createPlaylist(_ name: String, _ description: String?) -> Int64 {
        // Takes the lock itself: it prepares/steps on gTracksDb directly, and
        // without the lock a concurrent close()/switchTracksDb() could free the
        // connection between the guard and the step.
        dbLock.lock(); defer { dbLock.unlock() }
        guard let db = gTracksDb else { return 0 }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "INSERT INTO playlists (name, description) VALUES (?, ?)", -1, &stmt, nil) == SQLITE_OK else {
            return 0
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_text(stmt, 1, name, -1, SQLITE_TRANSIENT)
        if let description {
            sqlite3_bind_text(stmt, 2, description, -1, SQLITE_TRANSIENT)
        } else {
            sqlite3_bind_null(stmt, 2)
        }
        guard sqlite3_step(stmt) == SQLITE_DONE else { return 0 }
        return sqlite3_last_insert_rowid(db)
    }

    static func getPlaylists() -> [[String: Any]] {
        runTracksQuery("SELECT * FROM playlists ORDER BY updated_at DESC", [])
    }

    @discardableResult
    static func addToPlaylist(_ playlistId: Int64, _ trackId: Int64) -> Bool {
        let rows = runTracksQuery("SELECT COALESCE(MAX(position), -1) + 1 as next_pos FROM playlist_tracks WHERE playlist_id = ?", [NSNumber(value: playlistId)])
        let pos = (rows.first?["next_pos"] as? NSNumber)?.int64Value ?? 0
        return runTracksExec("INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
                [NSNumber(value: playlistId), NSNumber(value: trackId), NSNumber(value: pos)])
    }

    /// Append tracks AFTER the playlist's current tail. The bridge used to
    /// hardcode startAt 0, so adding a batch to a non-empty playlist wrote
    /// duplicate positions and getPlaylistTracks (ORDER BY position) reordered
    /// the list nondeterministically.
    @discardableResult
    static func addTracksToPlaylist(_ playlistId: Int64, _ trackIds: [Any]) -> Bool {
        let rows = runTracksQuery(
            "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks WHERE playlist_id = ?",
            [NSNumber(value: playlistId)])
        let start = (rows.first?["next_pos"] as? NSNumber)?.int64Value ?? 0
        return insertPlaylistTracks(playlistId, trackIds, startAt: start, orIgnore: true)
    }

    // P9: Shared helper for playlist track insertion to avoid code duplication
    private static func insertPlaylistTracks(_ playlistId: Int64, _ trackIds: [Any], startAt pos: Int64, orIgnore: Bool = false) -> Bool {
        // Same invariant as createPlaylist: direct prepare/step on gTracksDb
        // must hold the lock. Recursive, so the runTracksExec below is safe.
        dbLock.lock(); defer { dbLock.unlock() }
        guard let db = gTracksDb else { return false }
        let insertSQL = orIgnore
            ? "INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)"
            : "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, insertSQL, -1, &stmt, nil) == SQLITE_OK else {
            NSLog("[db] insertPlaylistTracks prepare failed: %s", sqlite3_errmsg(db))
            return false
        }
        defer { sqlite3_finalize(stmt) }
        var currentPos = pos
        var allOk = true
        for tid in trackIds {
            guard let num = tid as? NSNumber else { allOk = false; continue }
            sqlite3_bind_int64(stmt, 1, playlistId)
            sqlite3_bind_int64(stmt, 2, num.int64Value)
            sqlite3_bind_int64(stmt, 3, currentPos)
            currentPos += 1
            if sqlite3_step(stmt) != SQLITE_DONE { allOk = false }
            _ = sqlite3_reset(stmt)
        }
        return allOk
            && runTracksExec("UPDATE playlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [NSNumber(value: playlistId)])
    }

    @discardableResult
    static func setPlaylistTracks(_ playlistId: Int64, _ trackIds: [Any]) -> Bool {
        // DELETE + every INSERT must be one unit: a failure halfway through the
        // old two-step left the playlist emptied instead of unchanged.
        do {
            return try inTracksTransaction {
                guard runTracksExec("DELETE FROM playlist_tracks WHERE playlist_id = ?", [NSNumber(value: playlistId)]) else {
                    throw TransactionError.statementFailed("tracks", "DELETE playlist_tracks")
                }
                guard insertPlaylistTracks(playlistId, trackIds, startAt: 0, orIgnore: false) else {
                    throw TransactionError.statementFailed("tracks", "INSERT playlist_tracks")
                }
                return true
            }
        } catch {
            NSLog("[db] setPlaylistTracks failed: %@", error.localizedDescription)
            return false
        }
    }

    static func getPlaylistTracks(_ playlistId: Int64) -> [[String: Any]] {
        runTracksQuery("SELECT t.*, pt.position, pt.added_at as added_to_playlist_at"
                 + " FROM playlist_tracks pt JOIN tracks t ON pt.track_id = t.id"
                 + " WHERE pt.playlist_id = ? ORDER BY pt.position", [NSNumber(value: playlistId)])
    }

    @discardableResult
    static func removeTrackFromPlaylist(_ playlistId: Int64, _ trackId: Int64) -> Bool {
        runTracksExec("DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
                [NSNumber(value: playlistId), NSNumber(value: trackId)])
    }

    @discardableResult
    static func deletePlaylist(_ playlistId: Int64) -> Bool {
        runTracksExec("DELETE FROM playlists WHERE id = ?", [NSNumber(value: playlistId)])
    }

    @discardableResult
    static func renamePlaylist(_ playlistId: Int64, _ name: String?) -> Bool {
        runTracksExec("UPDATE playlists SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                [name ?? "", NSNumber(value: playlistId)])
    }

    // MARK: - transactions

    /// A transaction that fails for any reason is surfaced to the caller; the
    /// old `begin/commit/rollback` trio acquired the lock separately for each
    /// statement, so two writers could interleave and a rollback could take the
    /// other writer's rows with it. `inTracksTransaction` holds `dbLock` for the
    /// whole scope: no other reader/writer can join, BEGIN/COMMIT/ROLLBACK
    /// cannot race, and a body that throws always rolls back.
    enum TransactionError: LocalizedError {
        case beginFailed(String)
        case commitFailed(String)
        case statementFailed(String, String)

        var errorDescription: String? {
            switch self {
            case .beginFailed(let db): return "BEGIN failed on the \(db) database"
            case .commitFailed(let db): return "COMMIT failed on the \(db) database"
            case .statementFailed(let db, let sql): return "statement failed on the \(db) database: \(sql)"
            }
        }
    }

    /// Tracks DB (tracks, playlists, play_history). `dbLock` is recursive, so
    /// the body may call any runTracks*/insert* helper as usual.
    static func inTracksTransaction<T>(_ body: () throws -> T) throws -> T {
        dbLock.lock()
        defer { dbLock.unlock() }
        guard runTracksExec("BEGIN IMMEDIATE", []) else {
            throw TransactionError.beginFailed("tracks")
        }
        do {
            let value = try body()
            guard runTracksExec("COMMIT", []) else {
                _ = runTracksExec("ROLLBACK", [])
                throw TransactionError.commitFailed("tracks")
            }
            return value
        } catch {
            _ = runTracksExec("ROLLBACK", [])
            throw error
        }
    }

    /// Config DB (settings, imported_symlinks). A transaction belongs to the
    /// connection that opened it, so config writers must use this and not the
    /// tracks scope.
    static func inConfigTransaction<T>(_ body: () throws -> T) throws -> T {
        dbLock.lock()
        defer { dbLock.unlock() }
        guard runExec("BEGIN IMMEDIATE", []) else {
            throw TransactionError.beginFailed("config")
        }
        do {
            let value = try body()
            guard runExec("COMMIT", []) else {
                _ = runExec("ROLLBACK", [])
                throw TransactionError.commitFailed("config")
            }
            return value
        } catch {
            _ = runExec("ROLLBACK", [])
            throw error
        }
    }

    // MARK: - LRC (tracks DB)

    /// Record the track's lyrics file. `source` says where the lyrics came
    /// from ('file' embedded in the audio, 'sidecar' next to it, 'plugin' from
    /// an online backend); passing a nil path clears both the reference and
    /// the recorded source, since there is nothing left to describe.
    @discardableResult
    static func setTrackLrc(_ trackId: Int64, _ lrcPath: String?, source: String? = nil) -> Bool {
        // Build the provenance value as an explicit Any: `lrcPath == nil ?
        // NSNull() : (source ?? NSNull())` hands bindParam an Optional, which
        // it stringifies into the column as "Optional(\"plugin\")".
        var sourceValue: Any = NSNull()
        if lrcPath != nil, let source { sourceValue = source }
        return runTracksExec("UPDATE tracks SET lrc_path = ?, lyrics_source = ? WHERE id = ?",
                [lrcPath ?? NSNull(), sourceValue, NSNumber(value: trackId)])
    }

    /// Record the track's cover file; see setTrackLrc for the source contract.
    @discardableResult
    static func setTrackCover(_ trackId: Int64, _ coverPath: String?, source: String? = nil) -> Bool {
        var sourceValue: Any = NSNull()
        if coverPath != nil, let source { sourceValue = source }
        return runTracksExec("UPDATE tracks SET cover_path = ?, cover_source = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                [coverPath ?? NSNull(), sourceValue, NSNumber(value: trackId)])
    }

    static func getTrackLrc(_ trackId: Int64) -> String? {
        let rows = runTracksQuery("SELECT lrc_path FROM tracks WHERE id = ?", [NSNumber(value: trackId)])
        guard let v = rows.first?["lrc_path"], !(v is NSNull) else { return nil }
        return v as? String
    }

    static func getTrackLyricsSource(_ trackId: Int64) -> String? {
        let rows = runTracksQuery("SELECT lyrics_source FROM tracks WHERE id = ?", [NSNumber(value: trackId)])
        guard let v = rows.first?["lyrics_source"], !(v is NSNull) else { return nil }
        return v as? String
    }

    /// Provenance of the track's title/artist/album fields.
    @discardableResult
    static func setTrackMetaSource(_ trackId: Int64, _ source: String?) -> Bool {
        runTracksExec("UPDATE tracks SET meta_source = ? WHERE id = ?",
                [source ?? NSNull(), NSNumber(value: trackId)])
    }

    @discardableResult
    static func clearTrackLrc(_ trackId: Int64) -> Bool {
        runTracksExec("UPDATE tracks SET lrc_path = NULL, lyrics_source = NULL WHERE id = ?",
                [NSNumber(value: trackId)])
    }

    static func countTracksWithCover(_ coverPath: String) -> Int64 {
        let rows = runTracksQuery("SELECT COUNT(*) AS c FROM tracks WHERE cover_path = ?", [coverPath])
        return (rows.first?["c"] as? NSNumber)?.int64Value ?? 0
    }

    @discardableResult
    static func resetDatabase() -> Bool {
        // A reset is a promise that the library is gone. Clear the tracks DB in
        // one transaction, clear the pre-split legacy tables on the config
        // connection, then leave a marker so migrateToSplitDb can never copy
        // the old rows back on the next launch. The outer lock keeps a library
        // switch (which runs the migration) from slotting in between the phases.
        dbLock.lock(); defer { dbLock.unlock() }
        do {
            try inTracksTransaction {
                guard let db = gTracksDb else {
                    throw TransactionError.statementFailed("tracks", "reset: database closed")
                }
                var err: UnsafeMutablePointer<CChar>?
                let rc = sqlite3_exec(db,
                    "DELETE FROM playlist_tracks; DELETE FROM play_history; DELETE FROM playlists;"
                    + " DELETE FROM tracks;",
                    nil, nil, &err)
                if rc != SQLITE_OK {
                    let message = err.map { String(cString: $0) } ?? "?"
                    if let err { sqlite3_free(err) }
                    NSLog("[db] reset failed: %@", message)
                    throw TransactionError.statementFailed("tracks", "reset")
                }
            }
        } catch {
            NSLog("[db] reset rolled back: %@", error.localizedDescription)
            return false
        }

        clearLegacySplitTables()
        _ = setSetting(splitMigrationDoneKey, "1")
        return true
    }

    /// Remove the pre-split track tables and the symlink trust records from the
    /// config DB. A reset must not leave a second copy of the library that the
    /// next migration can resurrect.
    private static func clearLegacySplitTables() {
        dbLock.lock(); defer { dbLock.unlock() }
        guard let db = gDb else { return }
        // The tables only exist in pre-split databases; missing-table errors on
        // a fresh install are expected. Run each DELETE separately so one absent
        // table cannot stop the others from being cleared.
        for table in ["playlist_tracks", "play_history", "playlists", "tracks"] {
            var err: UnsafeMutablePointer<CChar>?
            let rc = sqlite3_exec(db, "DELETE FROM \(table)", nil, nil, &err)
            if rc != SQLITE_OK, let err {
                NSLog("[db] legacy clear %@ failed: %@", table, String(cString: err))
                sqlite3_free(err)
            }
        }
        // Symlink trust records describe tracks that no longer exist after the
        // reset; a later import records the ones it re-creates.
        _ = sqlite3_exec(db, "DELETE FROM imported_symlinks", nil, nil, nil)
    }

    // MARK: - tracks DB path accessor

    static func tracksDbPath() -> String? { gTracksDbPath }

    // MARK: - play session helpers

    @discardableResult
    static func startPlaySession(_ trackId: Int64) -> Int64 {
        dbLock.lock(); defer { dbLock.unlock() }
        guard let db = gTracksDb else { return 0 }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "INSERT INTO play_history (track_id, started_at) VALUES (?, datetime('now'))", -1, &stmt, nil) == SQLITE_OK else {
            return 0
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int64(stmt, 1, trackId)
        guard sqlite3_step(stmt) == SQLITE_DONE else { return 0 }
        return sqlite3_last_insert_rowid(db)
    }

    @discardableResult
    static func endPlaySession(_ historyId: Int64, _ duration: Double, _ percentage: Double) -> Bool {
        // A session can legitimately outlast the file when the user seeks back
        // and keeps listening; the stored "listening time" must still be bounded
        // by the track's own length. Unknown duration (0) is left untouched.
        let rows = runTracksQuery(
            "SELECT t.duration AS d FROM play_history h JOIN tracks t ON t.id = h.track_id WHERE h.id = ?",
            [NSNumber(value: historyId)])
        let trackDuration = (rows.first?["d"] as? NSNumber)?.doubleValue ?? 0
        var seconds = duration.isFinite ? Swift.max(duration, 0) : 0
        if trackDuration.isFinite, trackDuration > 0 { seconds = Swift.min(seconds, trackDuration) }
        let percent = percentage.isFinite ? Swift.min(Swift.max(percentage, 0), 100) : 0
        return runTracksExec(
            "UPDATE play_history SET ended_at = datetime('now'), duration_seconds = ?, play_percentage = ? WHERE id = ?",
            [NSNumber(value: seconds), NSNumber(value: percent), NSNumber(value: historyId)])
    }

    static func getListeningStats(_ metric: String = "plays") -> [String: Any] {
        // Only two fixed orderings; never interpolate a caller-provided string.
        let trackOrder = metric == "time"
            ? "total_listen_time DESC, play_count DESC, t.title ASC"
            : "play_count DESC, total_listen_time DESC, t.title ASC"
        let artistOrder = metric == "time"
            ? "total_listen_time DESC, play_count DESC, t.artist ASC"
            : "play_count DESC, total_listen_time DESC, t.artist ASC"
        var d: [String: Any] = [:]
        let r1 = runTracksQuery("SELECT COUNT(*) AS c FROM tracks", [])
        d["totalTracks"] = r1.first?["c"] ?? 0
        let r2 = runTracksQuery("SELECT COALESCE(SUM(duration), 0) AS d FROM tracks", [])
        d["totalDuration"] = r2.first?["d"] ?? 0
        let r3 = runTracksQuery("SELECT COUNT(*) AS c FROM play_history", [])
        d["totalPlays"] = r3.first?["c"] ?? 0
        let r4 = runTracksQuery("SELECT COUNT(DISTINCT track_id) AS c FROM play_history", [])
        d["uniqueTracks"] = r4.first?["c"] ?? 0
        // Keep the response shape aligned with the Stats view. Older builds
        // returned only the four summary counters, which made the renderer
        // dereference missing arrays and turn the whole page black.
        let r5 = runTracksQuery("SELECT COALESCE(SUM(duration_seconds), 0) AS t FROM play_history", [])
        d["totalTime"] = r5.first?["t"] ?? 0
        d["uniqueTracksPlayed"] = d["uniqueTracks"] ?? 0
        d["topTracks"] = runTracksQuery("""
            SELECT t.id, t.title, t.artist,
                   COUNT(h.id) AS play_count,
                   COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time
            FROM play_history h JOIN tracks t ON t.id = h.track_id
            GROUP BY h.track_id ORDER BY \(trackOrder) LIMIT 20
            """, [])
        d["topArtists"] = runTracksQuery("""
            SELECT t.artist,
                   COUNT(h.id) AS play_count,
                   COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time
            FROM play_history h JOIN tracks t ON t.id = h.track_id
            GROUP BY t.artist ORDER BY \(artistOrder) LIMIT 20
            """, [])
        d["dailyStats"] = runTracksQuery("""
            SELECT date(started_at) AS date,
                   COALESCE(SUM(duration_seconds), 0) AS total_time,
                   COUNT(*) AS plays
            FROM play_history GROUP BY date(started_at)
            ORDER BY date DESC LIMIT 30
            """, [])
        return d
    }

    /// Escape LIKE wildcards so a search for "100%" is a literal search.
    private static func likePattern(_ raw: String) -> String {
        let escaped = raw
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "%", with: "\\%")
            .replacingOccurrences(of: "_", with: "\\_")
        return "%\(escaped)%"
    }

    /// Paginated, whitelisted query surface for the Extended Stats plugin.
    ///
    /// The renderer/plugin never supplies SQL: it selects a view, a search
    /// string and one of that view's sort keys. All ordering identifiers come
    /// from the maps below; only the search text and LIMIT/OFFSET are bound.
    static func queryStats(_ params: [String: Any]) -> [String: Any] {
        let view = (params["view"] as? String) ?? ""
        let rawSearch = (params["search"] as? String) ?? ""
        let search = String(rawSearch.prefix(200)).trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = Swift.min(Swift.max((params["limit"] as? NSNumber)?.intValue ?? 50, 1), 200)
        let offset = Swift.min(Swift.max((params["offset"] as? NSNumber)?.intValue ?? 0, 0), 1_000_000)
        let sortBy = (params["sortBy"] as? String) ?? ""
        let sortDir = ((params["sortDir"] as? String) ?? "desc").lowercased() == "asc" ? "ASC" : "DESC"
        let metric = (params["metric"] as? String) == "time" ? "time" : "plays"
        let pattern = likePattern(search)
        let hasSearch = !search.isEmpty
        let likeArgs: [Any] = hasSearch ? [pattern, pattern] : []

        func page(_ rows: [[String: Any]], _ total: Int) -> [String: Any] {
            ["rows": rows, "total": NSNumber(value: total),
             "limit": NSNumber(value: limit), "offset": NSNumber(value: offset)]
        }
        func total(_ sql: String, _ args: [Any]) -> Int {
            (runTracksQuery(sql, args).first?["c"] as? NSNumber)?.intValue ?? 0
        }

        switch view {
        case "top_tracks":
            let whereSQL = hasSearch ? "WHERE (t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\')" : ""
            let order = metric == "time"
                ? "total_listen_time DESC, play_count DESC, t.title ASC"
                : "play_count DESC, total_listen_time DESC, t.title ASC"
            let totalRows = total("SELECT COUNT(DISTINCT h.track_id) AS c FROM play_history h"
                + " JOIN tracks t ON t.id = h.track_id \(whereSQL)", likeArgs)
            var args = likeArgs
            args.append(contentsOf: [NSNumber(value: limit), NSNumber(value: offset)])
            let rows = runTracksQuery("""
                SELECT t.id, t.title, t.artist,
                       COUNT(h.id) AS play_count,
                       COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time
                FROM play_history h JOIN tracks t ON t.id = h.track_id
                \(whereSQL)
                GROUP BY h.track_id ORDER BY \(order) LIMIT ? OFFSET ?
                """, args)
            return page(rows, totalRows)

        case "top_artists":
            let whereSQL = hasSearch ? "WHERE t.artist LIKE ? ESCAPE '\\'" : ""
            let args: [Any] = hasSearch ? [pattern] : []
            let order = metric == "time"
                ? "total_listen_time DESC, play_count DESC, t.artist ASC"
                : "play_count DESC, total_listen_time DESC, t.artist ASC"
            let totalRows = total("SELECT COUNT(DISTINCT t.artist) AS c FROM play_history h"
                + " JOIN tracks t ON t.id = h.track_id \(whereSQL)", args)
            var rowsArgs = args
            rowsArgs.append(contentsOf: [NSNumber(value: limit), NSNumber(value: offset)])
            let rows = runTracksQuery("""
                SELECT t.artist,
                       COUNT(h.id) AS play_count,
                       COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time
                FROM play_history h JOIN tracks t ON t.id = h.track_id
                \(whereSQL)
                GROUP BY t.artist ORDER BY \(order) LIMIT ? OFFSET ?
                """, rowsArgs)
            return page(rows, totalRows)

        case "history":
            let sortMap = ["started_at": "h.started_at", "duration_seconds": "h.duration_seconds",
                           "play_percentage": "h.play_percentage", "title": "t.title", "artist": "t.artist"]
            let orderCol = sortMap[sortBy] ?? "h.started_at"
            let whereSQL = hasSearch ? "WHERE (t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\')" : ""
            let totalRows = total("SELECT COUNT(*) AS c FROM play_history h"
                + " JOIN tracks t ON t.id = h.track_id \(whereSQL)", likeArgs)
            var args = likeArgs
            args.append(contentsOf: [NSNumber(value: limit), NSNumber(value: offset)])
            let rows = runTracksQuery("""
                SELECT h.id, h.track_id, t.title, t.artist, h.started_at, h.ended_at,
                       h.duration_seconds, h.play_percentage
                FROM play_history h JOIN tracks t ON t.id = h.track_id
                \(whereSQL)
                ORDER BY \(orderCol) \(sortDir), h.id \(sortDir) LIMIT ? OFFSET ?
                """, args)
            return page(rows, totalRows)

        case "tracks":
            let sortMap = ["title": "title", "artist": "artist", "album": "album",
                           "year": "year", "duration": "duration", "imported_at": "imported_at"]
            let orderCol = sortMap[sortBy] ?? "imported_at"
            let whereSQL = hasSearch
                ? "WHERE (title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\'"
                    + " OR album LIKE ? ESCAPE '\\' OR genre LIKE ? ESCAPE '\\')"
                : ""
            let args: [Any] = hasSearch ? [pattern, pattern, pattern, pattern] : []
            let totalRows = total("SELECT COUNT(*) AS c FROM tracks \(whereSQL)", args)
            var rowsArgs = args
            rowsArgs.append(contentsOf: [NSNumber(value: limit), NSNumber(value: offset)])
            let rows = runTracksQuery("""
                SELECT id, title, artist, album, genre, year, duration, file_format,
                       bitrate, sample_rate, imported_at
                FROM tracks \(whereSQL)
                ORDER BY \(orderCol) \(sortDir), id \(sortDir) LIMIT ? OFFSET ?
                """, rowsArgs)
            return page(rows, totalRows)

        case "playlists":
            let sortMap = ["name": "p.name", "created_at": "p.created_at",
                           "updated_at": "p.updated_at", "track_count": "track_count"]
            let orderCol = sortMap[sortBy] ?? "p.updated_at"
            let whereSQL = hasSearch
                ? "WHERE (p.name LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\')"
                : ""
            let totalRows = total("SELECT COUNT(*) AS c FROM playlists p \(whereSQL)", likeArgs)
            var args = likeArgs
            args.append(contentsOf: [NSNumber(value: limit), NSNumber(value: offset)])
            let rows = runTracksQuery("""
                SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
                       (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count
                FROM playlists p \(whereSQL)
                ORDER BY \(orderCol) \(sortDir), p.id \(sortDir) LIMIT ? OFFSET ?
                """, args)
            return page(rows, totalRows)

        default:
            return page([], 0)
        }
    }

    static func getAllPlaylists() -> [[String: Any]] {
        runTracksQuery("SELECT * FROM playlists ORDER BY updated_at DESC", [])
    }

    @discardableResult
    static func addTrackToPlaylist(_ playlistId: Int64, _ trackId: Int64) -> Bool {
        let rows = runTracksQuery("SELECT COALESCE(MAX(position), -1) + 1 as next_pos FROM playlist_tracks WHERE playlist_id = ?", [NSNumber(value: playlistId)])
        let pos = (rows.first?["next_pos"] as? NSNumber)?.int64Value ?? 0
        return runTracksExec("INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
                [NSNumber(value: playlistId), NSNumber(value: trackId), NSNumber(value: pos)])
    }

}
