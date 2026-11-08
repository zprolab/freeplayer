// FreePlayer — XCTest unit tests for the SQLite Database layer.

import XCTest
import SQLite3
@testable import FreePlayer

final class DatabaseTests: XCTestCase {

    private var tempDbPath: String!
    private var tempLibDir: String!

    override func setUp() {
        super.setUp()
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("fp_test_\(UUID().uuidString)")
        tempDbPath = tmp.appendingPathComponent("config.db").path
        tempLibDir = tmp.appendingPathComponent("library").path
        try? FileManager.default.createDirectory(atPath: tempLibDir, withIntermediateDirectories: true)
    }

    override func tearDown() {
        Database.close()
        if let parent = (tempDbPath as NSString).deletingLastPathComponent as String? {
            try? FileManager.default.removeItem(atPath: parent)
        }
        super.tearDown()
    }

    private func openTracksDb() {
        Database.open(tempDbPath)
        Database.setSetting("library_dir", tempLibDir)
        Database.openTracksDb(tempLibDir + "/tracks.db")
    }

    private func insertTrack(_ title: String, _ path: String, _ duration: Double = 100) {
        Database.insertTrack([
            "title": title, "artist": "Artist", "album": "Album",
            "duration": duration, "file_path": path,
            "file_name": (path as NSString).lastPathComponent,
            "file_format": (path as NSString).pathExtension,
        ])
    }

    // MARK: - Open / Close

    func testOpenAndClose() {
        XCTAssertTrue(Database.open(tempDbPath))
        XCTAssertTrue(Database.isOpen)
        Database.close()
        XCTAssertFalse(Database.isOpen)
    }

    func testCloseWithoutOpenDoesNotCrash() {
        Database.close()
    }

    // MARK: - Settings

    func testSetAndGetSetting() {
        Database.open(tempDbPath)
        Database.setSetting("theme", "dark")
        XCTAssertEqual(Database.getSetting("theme", nil), "dark")
    }

    func testOverwriteSetting() {
        Database.open(tempDbPath)
        Database.setSetting("key", "old")
        Database.setSetting("key", "new")
        XCTAssertEqual(Database.getSetting("key", nil), "new")
    }

    func testDeleteSettingViaNil() {
        Database.open(tempDbPath)
        Database.setSetting("to_delete", "value")
        Database.setSetting("to_delete", nil)
        XCTAssertNil(Database.getSetting("to_delete", nil))
    }

    func testGetSettingReturnsDefault() {
        Database.open(tempDbPath)
        XCTAssertEqual(Database.getSetting("missing", "fallback"), "fallback")
    }

    func testUnicodeSetting() {
        Database.open(tempDbPath)
        Database.setSetting("jp", "日本語テスト")
        Database.setSetting("cn", "中文测试")
        XCTAssertEqual(Database.getSetting("jp", nil), "日本語テスト")
        XCTAssertEqual(Database.getSetting("cn", nil), "中文测试")
    }

    // MARK: - Tracks DB

    func testTracksDbOpen() {
        openTracksDb()
        XCTAssertNotNil(Database.tracksDbPath())
        Database.close()
    }

    func testTransactionCommit() {
        openTracksDb()
        XCTAssertNoThrow(try Database.inTracksTransaction {
            XCTAssertTrue(Database.insertTrack([
                "title": "Inside", "file_path": "/lib/inside.mp3",
                "file_name": "inside.mp3", "file_format": "mp3",
            ]))
        })
        XCTAssertEqual(Database.getTrackCount(), 1)
        Database.close()
    }

    func testTransactionRollback() {
        openTracksDb()
        struct Boom: Error {}
        XCTAssertThrowsError(try Database.inTracksTransaction {
            _ = Database.insertTrack([
                "title": "Gone", "file_path": "/lib/gone.mp3",
                "file_name": "gone.mp3", "file_format": "mp3",
            ])
            throw Boom()
        })
        XCTAssertEqual(Database.getTrackCount(), 0, "a throwing body must roll back")
        Database.close()
    }

    // MARK: - Track CRUD

    func testReimportKeepsUserEdits() {
        openTracksDb()
        insertTrack("Mine", "/lib/mine.mp3")
        XCTAssertTrue(Database.updateTrack(Database.getTrackIdByPath("/lib/mine.mp3")!, [
            "title": "My Own Title", "artist": "My Artist", "meta_source": "user",
        ]))
        // A later scan of the same file carries the file's own tags.
        XCTAssertTrue(Database.insertTrack([
            "title": "File Title", "artist": "File Artist", "album": "File Album",
            "duration": 222, "file_path": "/lib/mine.mp3", "file_name": "mine.mp3",
            "file_format": "mp3", "bitrate": 320, "meta_source": "file",
        ]))
        let rows = Database.getAllTracks("", "title", "ASC")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0]["title"] as? String, "My Own Title")
        XCTAssertEqual(rows[0]["artist"] as? String, "My Artist")
        XCTAssertEqual(rows[0]["meta_source"] as? String, "user")
        // Technical facts still follow the file.
        XCTAssertEqual((rows[0]["duration"] as? NSNumber)?.doubleValue, 222)
        XCTAssertEqual((rows[0]["bitrate"] as? NSNumber)?.intValue, 320)
        Database.close()
    }

    func testInsertAndGetTrack() {
        openTracksDb()
        insertTrack("Test Song", "/tmp/test.mp3")
        XCTAssertEqual(Database.getTrackCount(), 1)
        let tracks = Database.getAllTracks("", "title", "ASC")
        XCTAssertEqual(tracks.count, 1)
        XCTAssertEqual(tracks.first?["title"] as? String, "Test Song")
        Database.close()
    }

    func testInsertMultipleTracks() {
        openTracksDb()
        insertTrack("Song A", "/tmp/a.mp3")
        insertTrack("Song B", "/tmp/b.mp3")
        insertTrack("Song C", "/tmp/c.mp3")
        XCTAssertEqual(Database.getTrackCount(), 3)
        Database.close()
    }

    func testDeleteTrack() {
        openTracksDb()
        insertTrack("Delete Me", "/tmp/delete.mp3")
        XCTAssertEqual(Database.getTrackCount(), 1)
        let tracks = Database.getAllTracks("", "imported_at", "ASC")
        if let trackId = tracks.first?["id"] as? Int64 {
            Database.deleteTrack(trackId)
        }
        XCTAssertEqual(Database.getTrackCount(), 0)
        Database.close()
    }

    func testGetTrackById() {
        openTracksDb()
        insertTrack("Findable", "/tmp/find.mp3")
        let tracks = Database.getAllTracks("", "imported_at", "ASC")
        guard let trackId = tracks.first?["id"] as? Int64 else {
            XCTFail("Track not found"); return
        }
        let found = Database.getTrackById(trackId) as? [String: Any]
        XCTAssertNotNil(found)
        XCTAssertEqual(found?["title"] as? String, "Findable")
        Database.close()
    }

    func testSearchTracks() {
        openTracksDb()
        insertTrack("Hello World", "/tmp/1.mp3")
        insertTrack("Goodbye World", "/tmp/2.mp3")
        insertTrack("Hello Again", "/tmp/3.mp3")
        let results = Database.getAllTracks("Hello", "title", "ASC")
        XCTAssertEqual(results.count, 2)
        Database.close()
    }

    func testSortTracks() {
        openTracksDb()
        insertTrack("Zebra", "/tmp/1.mp3")
        insertTrack("Apple", "/tmp/2.mp3")
        insertTrack("Mango", "/tmp/3.mp3")
        let asc = Database.getAllTracks("", "title", "ASC")
        XCTAssertEqual(asc.first?["title"] as? String, "Apple")
        XCTAssertEqual(asc.last?["title"] as? String, "Zebra")
        let desc = Database.getAllTracks("", "title", "DESC")
        XCTAssertEqual(desc.first?["title"] as? String, "Zebra")
        XCTAssertEqual(desc.last?["title"] as? String, "Apple")
        Database.close()
    }

    // MARK: - Stats

    func testGetTotalDuration() {
        openTracksDb()
        insertTrack("A", "/tmp/1.mp3", 120)
        insertTrack("B", "/tmp/2.mp3", 180)
        let total = Database.getTotalDuration()
        XCTAssertEqual(total, 300.0, accuracy: 0.1)
        Database.close()
    }

    func testGetStats() {
        openTracksDb()
        insertTrack("A", "/tmp/1.mp3")
        insertTrack("B", "/tmp/2.mp3")
        let stats = Database.getStats()
        let count = (stats["totalTracks"] as? NSNumber)?.intValue ?? 0
        XCTAssertEqual(count, 2)
        Database.close()
    }

    // MARK: - Play History

    func testPlayStartAndEnd() {
        openTracksDb()
        insertTrack("Play Test", "/tmp/play.mp3")
        let tracks = Database.getAllTracks("", "imported_at", "ASC")
        guard let trackId = tracks.first?["id"] as? Int64 else {
            XCTFail("Track not found"); return
        }
        Database.playStart(trackId)
        let history = Database.getPlayHistory(10)
        XCTAssertEqual(history.count, 1)
        Database.close()
    }

    func testEndPlaySessionClampsDurationToTrackLength() {
        openTracksDb()
        insertTrack("Clamp", "/tmp/clamp.mp3", 100)
        let id = (Database.getAllTracks("", "title", "ASC").first?["id"] as? NSNumber)?.int64Value ?? 0
        let session = Database.startPlaySession(id)
        XCTAssertGreaterThan(session, 0)
        // 500 seconds cannot be listening time for a 100-second file.
        XCTAssertTrue(Database.endPlaySession(session, 500, 120))
        let row = Database.getPlayHistory(10).first
        XCTAssertEqual((row?["duration_seconds"] as? NSNumber)?.doubleValue ?? -1, 100, accuracy: 0.001)
        XCTAssertEqual((row?["play_percentage"] as? NSNumber)?.doubleValue ?? -1, 100, accuracy: 0.001)
        Database.close()
    }

    func testNormalizePlayHistoryClampsExistingRows() throws {
        openTracksDb()
        insertTrack("Legacy", "/tmp/legacy.mp3", 120)
        let id = (Database.getAllTracks("", "title", "ASC").first?["id"] as? NSNumber)?.int64Value ?? 0
        let session = Database.startPlaySession(id)
        XCTAssertTrue(Database.endPlaySession(session, 60, 50))

        // Simulate a row written by a pre-clamp build (the DB layer never
        // exposes a raw duration write, so use a second connection).
        let path = try XCTUnwrap(Database.tracksDbPath())
        var raw: OpaquePointer?
        XCTAssertEqual(sqlite3_open_v2(path, &raw, SQLITE_OPEN_READWRITE, nil), SQLITE_OK)
        defer { sqlite3_close(raw) }
        XCTAssertEqual(sqlite3_exec(raw, "UPDATE play_history SET duration_seconds = 999", nil, nil, nil), SQLITE_OK)

        Database.normalizePlayHistoryDurations()
        let row = Database.getPlayHistory(10).first
        XCTAssertEqual((row?["duration_seconds"] as? NSNumber)?.doubleValue ?? -1, 120, accuracy: 0.001)
        Database.close()
    }

    func testListeningStatsRanksByPlaysOrTime() {
        openTracksDb()
        insertTrack("Long", "/tmp/long.mp3", 300)
        insertTrack("Short", "/tmp/short.mp3", 60)
        let byId = Dictionary(uniqueKeysWithValues: Database.getAllTracks("", "title", "ASC").map {
            (($0["title"] as? String) ?? "", ($0["id"] as? NSNumber)?.int64Value ?? 0)
        })
        let longId = byId["Long"] ?? 0
        let shortId = byId["Short"] ?? 0
        XCTAssertTrue(Database.updateTrack(longId, ["artist": "Long Artist"]))
        XCTAssertTrue(Database.updateTrack(shortId, ["artist": "Short Artist"]))

        // One long listen (300s) vs three short ones (3 × 60s = 180s).
        for _ in 0..<1 {
            let s = Database.startPlaySession(longId)
            XCTAssertTrue(Database.endPlaySession(s, 300, 100))
        }
        for _ in 0..<3 {
            let s = Database.startPlaySession(shortId)
            XCTAssertTrue(Database.endPlaySession(s, 60, 100))
        }

        let byPlays = Database.getListeningStats("plays")
        let byTime = Database.getListeningStats("time")
        XCTAssertEqual((byPlays["topTracks"] as? [[String: Any]])?.first?["title"] as? String, "Short")
        XCTAssertEqual((byTime["topTracks"] as? [[String: Any]])?.first?["title"] as? String, "Long")
        XCTAssertEqual((byPlays["topArtists"] as? [[String: Any]])?.first?["artist"] as? String, "Short Artist")
        XCTAssertEqual((byTime["topArtists"] as? [[String: Any]])?.first?["artist"] as? String, "Long Artist")
        Database.close()
    }

    // MARK: - Playlists

    func testCreatePlaylist() {
        openTracksDb()
        Database.createPlaylist("My Playlist", "A test playlist")
        let playlists = Database.getPlaylists()
        XCTAssertEqual(playlists.count, 1)
        XCTAssertEqual(playlists.first?["name"] as? String, "My Playlist")
        Database.close()
    }

    func testDeletePlaylist() {
        openTracksDb()
        Database.createPlaylist("To Delete", nil)
        XCTAssertEqual(Database.getPlaylists().count, 1)
        let playlists = Database.getPlaylists()
        if let plId = playlists.first?["id"] as? Int64 {
            Database.deletePlaylist(plId)
        }
        XCTAssertEqual(Database.getPlaylists().count, 0)
        Database.close()
    }

    func testRenamePlaylist() {
        openTracksDb()
        Database.createPlaylist("Old Name", nil)
        let playlists = Database.getPlaylists()
        if let plId = playlists.first?["id"] as? Int64 {
            Database.renamePlaylist(plId, "New Name")
        }
        XCTAssertEqual(Database.getPlaylists().first?["name"] as? String, "New Name")
        Database.close()
    }

    // MARK: - LRC

    func testSetAndGetTrackLrc() {
        openTracksDb()
        insertTrack("LRC Test", "/tmp/lrc.mp3")
        let tracks = Database.getAllTracks("", "imported_at", "ASC")
        guard let trackId = tracks.first?["id"] as? Int64 else { return }
        Database.setTrackLrc(trackId, "/tmp/song.lrc")
        XCTAssertEqual(Database.getTrackLrc(trackId), "/tmp/song.lrc")
        Database.clearTrackLrc(trackId)
        XCTAssertNil(Database.getTrackLrc(trackId))
        Database.close()
    }

    // MARK: - Symlink

    func testRecordAndLookupSymlink() {
        Database.open(tempDbPath)
        Database.recordSymlink("/lib/link.mp3", "/real/source.mp3")
        XCTAssertEqual(Database.symlinkTarget("/lib/link.mp3"), "/real/source.mp3")
        XCTAssertNil(Database.symlinkTarget("/lib/nonexistent.mp3"))
        Database.close()
    }

    // MARK: - updateTrack allowlist (SQL-injection guard)

    func testUpdateTrackIgnoresNonWhitelistedAndInjectedKeys() {
        openTracksDb()
        insertTrack("Original", "/lib/original.mp3")
        guard let trackId = Database.getAllTracks("", "imported_at", "ASC").first?["id"] as? Int64 else {
            XCTFail("track insert failed"); Database.close(); return
        }
        // A whitelisted column updates; an un-whitelisted column and a key that
        // is a SQL fragment must be ignored rather than interpolated.
        Database.updateTrack(trackId, [
            "title": "Renamed",
            "file_path": "/lib/evil.mp3",
            "title = (SELECT file_path FROM tracks)": "x",
        ])
        let track = Database.getTrackById(trackId) as? [String: Any]
        XCTAssertEqual(track?["title"] as? String, "Renamed")
        XCTAssertEqual(track?["file_path"] as? String, "/lib/original.mp3")
        Database.close()
    }

    // MARK: - playlist append position

    func testAddTracksToPlaylistAppendsAfterTail() {
        openTracksDb()
        insertTrack("First", "/lib/1.mp3")
        insertTrack("Second", "/lib/2.mp3")
        let tracks = Database.getAllTracks("", "imported_at", "ASC")
        guard let p1 = tracks.first?["id"] as? Int64,
              let p2 = tracks.last?["id"] as? Int64 else {
            XCTFail("track inserts failed"); Database.close(); return
        }
        Database.createPlaylist("List", nil)
        guard let plId = Database.getPlaylists().first?["id"] as? Int64 else {
            XCTFail("playlist create failed"); Database.close(); return
        }
        Database.addTrackToPlaylist(plId, p1)
        // Pre-fix this hardcoded position 0 and collided with p1's slot.
        Database.addTracksToPlaylist(plId, [NSNumber(value: p2)])
        let rows = Database.getPlaylistTracks(plId)
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.first?["id"] as? Int64, p1)
        let positions = rows.compactMap { ($0["position"] as? NSNumber)?.int64Value }
        XCTAssertEqual(positions, [0, 1])
        Database.close()
    }

    // MARK: - provenance (file baseline bookkeeping)

    private func trackRow(_ id: Int64) -> [String: Any]? {
        Database.getTrackById(id) as? [String: Any]
    }

    func testTrackSourcesAreRecordedAndCleared() {
        openTracksDb()
        Database.insertTrack([
            "title": "Song", "artist": "Artist", "album": "Album", "duration": 100,
            "file_path": "/lib/song.mp3", "file_name": "song.mp3", "file_format": "mp3",
            "cover_path": "/lib/.covers/cover.jpg", "cover_source": "file",
            "meta_source": "file",
        ])
        guard let id = Database.getTrackIdByPath("/lib/song.mp3") else {
            XCTFail("insert did not land"); Database.close(); return
        }
        XCTAssertEqual(trackRow(id)?["meta_source"] as? String, "file")
        XCTAssertEqual(trackRow(id)?["cover_source"] as? String, "file")

        // An online backend's cover/lyrics rewrite the reference AND record
        // where the new value came from.
        _ = Database.setTrackCover(id, "/lib/.covers/cover-\(id).jpg", source: "plugin")
        _ = Database.setTrackLrc(id, "/lib/song.\(id).lrc", source: "plugin")
        XCTAssertEqual(trackRow(id)?["cover_source"] as? String, "plugin")
        XCTAssertEqual(Database.getTrackLyricsSource(id), "plugin")

        // Clearing the value clears its provenance with it — there is nothing
        // left for a source to describe.
        _ = Database.setTrackCover(id, nil)
        _ = Database.setTrackLrc(id, nil)
        XCTAssertNil(trackRow(id)?["cover_source"] as? String)
        XCTAssertNil(Database.getTrackLyricsSource(id))
        XCTAssertNil(Database.getTrackLrc(id))
        Database.close()
    }

    func testUpdateTrackStampsProvenance() {
        openTracksDb()
        insertTrack("Original", "/lib/song.mp3")
        guard let id = Database.getTrackIdByPath("/lib/song.mp3") else {
            XCTFail("track insert failed"); Database.close(); return
        }
        // The online fill-in carries its stamp through the same allowlisted call.
        Database.updateTrack(id, ["title": "Fetched", "meta_source": "plugin"])
        XCTAssertEqual(trackRow(id)?["title"] as? String, "Fetched")
        XCTAssertEqual(trackRow(id)?["meta_source"] as? String, "plugin")
        // A manual edit stamps itself, and a file baseline can be restored.
        Database.updateTrack(id, ["title": "Hand Edited", "meta_source": "user"])
        XCTAssertEqual(trackRow(id)?["meta_source"] as? String, "user")
        Database.setTrackMetaSource(id, "file")
        XCTAssertEqual(trackRow(id)?["meta_source"] as? String, "file")
        Database.close()
    }

    func testReimportKeepsAnOnlineCoverButPrefersEmbeddedArtwork() {
        openTracksDb()
        insertTrack("Song", "/lib/song.mp3")
        guard let id = Database.getTrackIdByPath("/lib/song.mp3") else {
            XCTFail("track insert failed"); Database.close(); return
        }
        _ = Database.setTrackCover(id, "/lib/.covers/cover-\(id).jpg", source: "plugin")

        // Re-import of a file without artwork: the baseline has nothing to say
        // about the cover, so the online one survives (pre-fix: NULL).
        insertTrackWithCover(id: id, coverPath: NSNull(), coverSource: NSNull())
        XCTAssertEqual(trackRow(id)?["cover_path"] as? String, "/lib/.covers/cover-\(id).jpg")
        XCTAssertEqual(trackRow(id)?["cover_source"] as? String, "plugin")

        // Re-import of a file that does embed artwork: the file wins.
        insertTrackWithCover(id: id, coverPath: "/lib/.covers/cover.jpg", coverSource: "file")
        XCTAssertEqual(trackRow(id)?["cover_path"] as? String, "/lib/.covers/cover.jpg")
        XCTAssertEqual(trackRow(id)?["cover_source"] as? String, "file")
        Database.close()
    }

    private func insertTrackWithCover(id: Int64, coverPath: Any, coverSource: Any) {
        Database.insertTrack([
            "title": "Song", "artist": "Artist", "album": "Album", "duration": 100,
            "file_path": "/lib/song.mp3", "file_name": "song.mp3", "file_format": "mp3",
            "cover_path": coverPath, "cover_source": coverSource, "meta_source": "file",
        ])
    }

    // MARK: - config DB transactions (the EQ save path)

    func testConfigTransactionCommitsSettings() {
        Database.open(tempDbPath)
        XCTAssertNoThrow(try Database.inConfigTransaction {
            XCTAssertTrue(Database.setSetting("probe", "1"))
        })
        XCTAssertEqual(Database.getSetting("probe", nil), "1")
        Database.close()
    }

    func testConfigTransactionRollsBackSettings() {
        Database.open(tempDbPath)
        struct Boom: Error {}
        XCTAssertThrowsError(try Database.inConfigTransaction {
            _ = Database.setSetting("probe", "1")
            throw Boom()
        })
        XCTAssertNil(Database.getSetting("probe", nil))
        Database.close()
    }

    func testConfigTransactionIsIndependentOfTheTracksTransaction() {
        openTracksDb()
        // The EQ save writes the CONFIG DB while an import owns the tracks DB.
        // The two scopes use the same recursive lock but different connections;
        // nesting must not deadlock and the config write must survive the
        // tracks rollback.
        XCTAssertNoThrow(try Database.inTracksTransaction {
            XCTAssertNoThrow(try Database.inConfigTransaction {
                XCTAssertTrue(Database.setSetting("probe", "1"))
            })
        })
        XCTAssertEqual(Database.getSetting("probe", nil), "1")
        Database.close()
    }

    // MARK: - bridge reply contracts (P0-1)

    private func dispatchCreatePlaylist(args: [Any]) -> (reply: Any?, rejected: String?) {
        let core = BridgeCore()
        FPBridge.registerPlaylists(into: core)
        var reply: Any?
        var rejected: String?
        core.dispatch(method: "createPlaylist", args: args, idNum: 1,
                      reply: { _, obj in reply = obj },
                      reject: { _, why in rejected = why })
        return (reply, rejected)
    }

    /// P0-1: createPlaylist resolves with a bare JSON number. The renderer's
    /// client seam only accepts `typeof id === 'number'`; the old
    /// ["lastInsertRowid": n] dict made every create throw while the row had
    /// already been written (retrying duplicated the playlist).
    func testCreatePlaylistBridgeRepliesWithBareNumber() {
        openTracksDb()
        let out = dispatchCreatePlaylist(args: [["name": "My List"]])
        XCTAssertNil(out.rejected)
        guard let id = out.reply as? NSNumber, !(out.reply is [String: Any]) else {
            Database.close()
            return XCTFail("createPlaylist must reply with a number, got \(String(describing: out.reply))")
        }
        XCTAssertGreaterThan(id.int64Value, 0)
        XCTAssertEqual((Database.getPlaylists().first?["id"] as? NSNumber)?.int64Value, id.int64Value)
        Database.close()
    }

    func testCreatePlaylistBridgeRejectsInvalidArguments() {
        openTracksDb()
        let invalidArgs: [[Any]] = [
            [],                                              // no argument at all
            [NSNull()],                                      // not a dictionary
            [["name": ""]],                                  // empty name
            [["name": String(repeating: "x", count: 513)]],  // over the 512 cap
            [["description": "no name"]],
        ]
        for args in invalidArgs {
            let out = dispatchCreatePlaylist(args: args)
            XCTAssertEqual(out.rejected, "invalid playlist", "args: \(args)")
            XCTAssertNil(out.reply, "must not reply on invalid args: \(args)")
        }
        XCTAssertEqual(Database.getPlaylists().count, 0)
        Database.close()
    }
}
