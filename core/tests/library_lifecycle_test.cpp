// FreePlayer core — Library lifecycle, settings, symlinks, reset and the
// one-shot legacy migration. Ports the behaviours exercised by
// shell/Tests/UnitTests/DatabaseTests.swift (open/close, settings, symlink,
// config transactions, reset) plus the migration path that file only covers
// indirectly.

#include <filesystem>
#include <string>

#include "fp/db.hpp"
#include "fp/library.hpp"
#include "fp/schema.hpp"
#include "test_util.hpp"

using fp::Json;

/// Json::asString() returns a reference INTO the value; binding it from a
/// temporary (e.g. temp.library.getTrack(id)["x"]) dangles once the temporary
/// dies. Copy the string out before comparing.
static std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

namespace {

/// One temp directory with both databases open, the Swift DatabaseTests.setUp
/// shape (config.db + library/tracks.db).
struct TempLibrary {
  std::string dir;
  fp::Library library;

  explicit TempLibrary(const std::string& tag) {
    dir = fptest::tempDir(tag);
    std::string error;
    FP_CHECK(library.openConfig(fptest::joinNative(dir, "config.db"), &error));
    FP_CHECK(library.openTracks(fptest::joinNative(dir, "tracks.db"), &error));
  }
  ~TempLibrary() {
    library.closeAll();
    fptest::removeDir(dir);
  }

  std::string path(const std::string& name) const {
    return fptest::joinNative(dir, name);
  }
};

std::string baseName(const std::string& path) {
  const size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

Json makeTrack(const std::string& title, const std::string& filePath,
               double duration = 100.0) {
  Json row = Json::object();
  row.set("title", Json::string(title));
  row.set("artist", Json::string("Artist"));
  row.set("album", Json::string("Album"));
  row.set("duration", Json::real(duration));
  row.set("file_path", Json::string(filePath));
  row.set("file_name", Json::string(baseName(filePath)));
  row.set("file_format", Json::string("mp3"));
  return row;
}

void insertTrack(fp::Library& library, const std::string& title,
                 const std::string& filePath, double duration = 100.0) {
  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack(title, filePath, duration), &inserted));
}

int64_t trackId(fp::Library& library, const std::string& filePath) {
  return library.trackIdByPath(filePath);
}

}  // namespace

// ── open / schema ───────────────────────────────────────────────────────────

FP_TEST(library_open_creates_schema_and_version) {
  TempLibrary temp("lib_schema");
  // A separate connection is how the rest of the app inspects the file; both
  // databases must carry the shared schema version (fp/schema.hpp kVersion).
  fp::Db config;
  std::string error;
  FP_CHECK(config.open(temp.path("config.db"), &error));
  FP_CHECK_EQ(fp::schema::userVersion(config), fp::schema::kVersion);
  auto settings = config.prepare("SELECT COUNT(*) AS c FROM settings", &error);
  FP_CHECK(settings != nullptr);
  FP_CHECK(settings->step(&error));
  config.close();

  fp::Db tracks;
  FP_CHECK(tracks.open(temp.path("tracks.db"), &error));
  FP_CHECK_EQ(fp::schema::userVersion(tracks), fp::schema::kVersion);
  tracks.close();
}

FP_TEST(library_open_creates_missing_parent_directory) {
  // sqlite3 creates the file but not the directory; a first launch starts with
  // neither (Database.swift:199-201).
  const std::string dir = fptest::tempDir("lib_parent");
  fp::Library library;
  std::string error;
  FP_CHECK(library.openConfig(dir + "/nested/deeper/config.db", &error));
  FP_CHECK(library.openTracks(dir + "/nested/deeper/tracks.db", &error));
  FP_CHECK(library.configOpen());
  FP_CHECK(library.tracksOpen());
  library.closeAll();
  fptest::removeDir(dir);
}

FP_TEST(library_refuses_newer_schema) {
  // A tracks.db written by a newer build must not be silently written by an
  // older one; schema.cpp enforces PRAGMA user_version and Library propagates
  // the failure instead of opening a read-only/blank view.
  const std::string dir = fptest::tempDir("lib_newer");
  {
    fp::Db newer;
    std::string error;
    FP_CHECK(newer.open(dir + "/config.db", &error));
    FP_CHECK(newer.exec("PRAGMA user_version=99;", &error));
  }
  fp::Library library;
  std::string error;
  FP_CHECK(!library.openConfig(dir + "/config.db", &error));
  FP_CHECK(error.find("newer") != std::string::npos);
  FP_CHECK(!library.configOpen());
  fptest::removeDir(dir);
}

FP_TEST(library_close_is_idempotent_and_closed_calls_are_safe) {
  const std::string dir = fptest::tempDir("lib_close");
  fp::Library library;
  library.closeAll();  // never opened
  std::string error;
  FP_CHECK(library.openConfig(fptest::joinNative(dir, "config.db"), &error));
  FP_CHECK(library.openTracks(fptest::joinNative(dir, "tracks.db"), &error));
  library.closeAll();
  library.closeAll();
  FP_CHECK(!library.configOpen());
  FP_CHECK(!library.tracksOpen());
  // Null-safe against a closed DB (Database.swift:12-13).
  FP_CHECK(library.getSetting("missing").isNull());
  FP_CHECK(!library.setSetting("k", "v"));
  FP_CHECK(library.getAllTracks("", "title", "ASC").isArray());
  FP_CHECK_EQ(library.getAllTracks("", "title", "ASC").size(), 0u);
  FP_CHECK(library.getTrack(1).isNull());
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(0));
  fptest::removeDir(dir);
}

FP_TEST(library_switch_tracks_repoints_at_library_directory) {
  TempLibrary temp("lib_switch");
  const std::string originalTracks = temp.library.tracksPath();
  insertTrack(temp.library, "One", temp.path("one.mp3"));
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));

  std::string error;
  const std::string second = temp.path("second-library");
  FP_CHECK(temp.library.switchTracks(second, &error));
  FP_CHECK_EQ(temp.library.tracksPath(), fptest::joinNative(second, "tracks.db"));
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(0));
  insertTrack(temp.library, "Two", (std::filesystem::path(second) / "two.mp3").string());

  // Switching back sees the original library again; the second one kept its own
  // row because it is a different file.
  FP_CHECK(temp.library.switchTracks(temp.dir, &error));
  FP_CHECK_EQ(temp.library.tracksPath(), originalTracks);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
  FP_CHECK_EQ(jsonString(temp.library.getAllTracks("", "title", "ASC").at(0)["title"]),
              std::string("One"));
  FP_CHECK(temp.library.switchTracks(temp.dir, &error));  // same path: no-op
  FP_CHECK(!temp.library.switchTracks("", &error));
}

// ── settings ────────────────────────────────────────────────────────────────

FP_TEST(library_settings_round_trip_and_unicode) {
  TempLibrary temp("lib_settings");
  FP_CHECK(temp.library.getSetting("theme").isNull());
  FP_CHECK(temp.library.setSetting("theme", "dark"));
  FP_CHECK(temp.library.setSetting("jp", "日本語テスト"));
  FP_CHECK(temp.library.setSetting("cn", "中文测试"));
  FP_CHECK_EQ(jsonString(temp.library.getSetting("theme")), std::string("dark"));
  FP_CHECK_EQ(jsonString(temp.library.getSetting("jp")), std::string("日本語テスト"));
  FP_CHECK_EQ(jsonString(temp.library.getSetting("cn")), std::string("中文测试"));
  // Upsert overwrites, it does not duplicate.
  FP_CHECK(temp.library.setSetting("theme", "light"));
  FP_CHECK_EQ(jsonString(temp.library.getSetting("theme")), std::string("light"));
}

FP_TEST(library_setting_null_deletes_and_delete_is_idempotent) {
  TempLibrary temp("lib_settings_null");
  FP_CHECK(temp.library.setSetting("to_delete", "value"));
  FP_CHECK(temp.library.deleteSetting("to_delete"));
  FP_CHECK(temp.library.getSetting("to_delete").isNull());
  FP_CHECK(temp.library.deleteSetting("to_delete"));  // already gone

  // setSetting(key, Json()) is the C++ spelling of Database.setting(key, nil).
  FP_CHECK(temp.library.setSetting("volume", "0.5"));
  FP_CHECK(temp.library.setSetting("volume", Json()));
  FP_CHECK(temp.library.getSetting("volume").isNull());

  // Non-string scalar values are stringified into the TEXT column.
  FP_CHECK(temp.library.setSetting("number", Json::integer(7)));
  FP_CHECK_EQ(jsonString(temp.library.getSetting("number")), std::string("7"));
}

// ── config / tracks transactions ────────────────────────────────────────────

FP_TEST(library_config_transaction_commits_and_rolls_back) {
  TempLibrary temp("lib_cfg_tx");
  std::string error;
  {
    fp::Library::Transaction tx(temp.library,
                                fp::Library::Transaction::Domain::Config);
    FP_CHECK(tx.begin(&error));
    FP_CHECK(temp.library.setSetting("probe", "1"));
    FP_CHECK(tx.commit(&error));
  }
  FP_CHECK_EQ(jsonString(temp.library.getSetting("probe")), std::string("1"));

  {
    fp::Library::Transaction tx(temp.library,
                                fp::Library::Transaction::Domain::Config);
    FP_CHECK(tx.begin(&error));
    FP_CHECK(temp.library.setSetting("probe", "2"));
    tx.rollback();
  }
  // The rolled-back write is gone; the committed value survives.
  FP_CHECK_EQ(jsonString(temp.library.getSetting("probe")), std::string("1"));

  // A scope that never commits rolls back in its destructor.
  {
    fp::Library::Transaction tx(temp.library,
                                fp::Library::Transaction::Domain::Config);
    FP_CHECK(tx.begin(&error));
    FP_CHECK(temp.library.setSetting("probe", "3"));
  }
  FP_CHECK_EQ(jsonString(temp.library.getSetting("probe")), std::string("1"));
}

FP_TEST(library_tracks_transaction_rolls_back_import) {
  TempLibrary temp("lib_trk_tx");
  std::string error;
  {
    fp::Library::Transaction tx(temp.library,
                                fp::Library::Transaction::Domain::Tracks);
    FP_CHECK(tx.begin(&error));
    insertTrack(temp.library, "Gone", temp.path("gone.mp3"));
    FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
    tx.rollback();
  }
  // A transaction that throws/returns early must take its rows with it
  // (DatabaseTests.testTransactionRollback).
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(0));
}

// ── symlinks ────────────────────────────────────────────────────────────────

FP_TEST(library_symlink_records_round_trip) {
  TempLibrary temp("lib_symlink");
  FP_CHECK(temp.library.symlinkTarget("/lib/link.mp3").isNull());
  FP_CHECK(temp.library.recordSymlink("/lib/link.mp3", "/real/source.mp3"));
  FP_CHECK_EQ(jsonString(temp.library.symlinkTarget("/lib/link.mp3")),
              std::string("/real/source.mp3"));
  FP_CHECK(temp.library.symlinkTarget("/lib/none.mp3").isNull());
  // Re-recording replaces the target (INSERT OR REPLACE).
  FP_CHECK(temp.library.recordSymlink("/lib/link.mp3", "/real/other.mp3"));
  FP_CHECK_EQ(jsonString(temp.library.symlinkTarget("/lib/link.mp3")),
              std::string("/real/other.mp3"));

  const Json all = temp.library.allSymlinks();
  FP_CHECK(all.isArray());
  FP_CHECK_EQ(all.size(), 1u);
  FP_CHECK_EQ(all.at(0)["lib_path"].asString(), std::string("/lib/link.mp3"));
  FP_CHECK_EQ(all.at(0)["target"].asString(), std::string("/real/other.mp3"));
}

// ── reset ───────────────────────────────────────────────────────────────────

FP_TEST(library_reset_clears_library_but_keeps_machine_settings) {
  TempLibrary temp("lib_reset");
  insertTrack(temp.library, "One", temp.path("one.mp3"));
  const int64_t id = trackId(temp.library, temp.path("one.mp3"));
  const int64_t playlist = temp.library.createPlaylist("List", Json::string("desc"));
  FP_CHECK(playlist > 0);
  FP_CHECK(temp.library.addToPlaylist(playlist, id));
  FP_CHECK(temp.library.playStart(id) > 0);
  FP_CHECK(temp.library.setSetting("library_dir", temp.dir));
  FP_CHECK(temp.library.recordSymlink("/lib/link.mp3", "/real/source.mp3"));

  FP_CHECK(temp.library.resetLibraryData());
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(0));
  FP_CHECK_EQ(temp.library.getPlaylists().size(), 0u);
  FP_CHECK_EQ(temp.library.getPlayHistory(50).size(), 0u);
  FP_CHECK_EQ(temp.library.loudnessStatus()["total"].asInt64(),
              static_cast<int64_t>(0));
  // Symlink trust records describe tracks that no longer exist.
  FP_CHECK(temp.library.symlinkTarget("/lib/link.mp3").isNull());
  FP_CHECK_EQ(temp.library.allSymlinks().size(), 0u);
  // Machine-local settings survive a library reset.
  FP_CHECK_EQ(jsonString(temp.library.getSetting("library_dir")), temp.dir);
  // The migration marker is written so an old pre-split library cannot be
  // resurrected on the next launch (Database.swift:1112).
  FP_CHECK_EQ(jsonString(temp.library.getSetting("db.split_migration_done")),
              std::string("1"));
}

FP_TEST(library_reset_without_tracks_db_fails) {
  const std::string dir = fptest::tempDir("lib_reset_closed");
  fp::Library library;
  std::string error;
  FP_CHECK(library.openConfig(fptest::joinNative(dir, "config.db"), &error));
  FP_CHECK(!library.resetLibraryData());
  library.closeAll();
  fptest::removeDir(dir);
}

// ── legacy split migration ──────────────────────────────────────────────────

FP_TEST(library_migrates_legacy_split_database) {
  // A pre-split install kept tracks/playlists/history in the config DB. The
  // tracks DB is created empty on every launch, so the migration must run after
  // opening it and copy the four tables across (Database.swift:357-484).
  const std::string dir = fptest::tempDir("lib_migrate");
  const std::string configPath = fptest::joinNative(dir, "config.db");
  // The pre-split config DB stored absolute paths; the tracks DB now lives
  // inside the library directory, so the migration must also rebase them (D6).
  const std::string libraryDir = fptest::joinNative(dir, "library");
  const std::string legacyA = fptest::joinNative(libraryDir, "legacy-a.mp3");
  const std::string legacyB = fptest::joinNative(libraryDir, "legacy-b.mp3");
  {
    fp::Db legacy;
    std::string error;
    FP_CHECK(legacy.open(configPath, &error));
    FP_CHECK(legacy.exec(
        "CREATE TABLE tracks ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,"
        " file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL);"
        "CREATE TABLE playlists ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,"
        " description TEXT);"
        "CREATE TABLE playlist_tracks ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, playlist_id INTEGER NOT NULL,"
        " track_id INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 0);"
        "CREATE TABLE play_history ("
        " id INTEGER PRIMARY KEY AUTOINCREMENT, track_id INTEGER NOT NULL,"
        " started_at DATETIME NOT NULL, duration_seconds REAL DEFAULT 0);"
        "INSERT INTO tracks (title, file_path, file_name)"
        " VALUES ('Legacy A', '" + legacyA + "', 'legacy-a.mp3');"
        "INSERT INTO tracks (title, file_path, file_name)"
        " VALUES ('Legacy B', '" + legacyB + "', 'legacy-b.mp3');"
        "INSERT INTO playlists (name, description) VALUES ('Old List', NULL);"
        "INSERT INTO playlist_tracks (playlist_id, track_id, position)"
        " VALUES (1, 1, 0);"
        "INSERT INTO play_history (track_id, started_at, duration_seconds)"
        " VALUES (1, datetime('now'), 30);",
        &error));
    legacy.close();
  }

  fp::Library library;
  std::string error;
  FP_CHECK(library.openConfig(configPath, &error));
  FP_CHECK(library.openTracks(fptest::joinNative(libraryDir, "tracks.db"), &error));
  FP_CHECK(library.migrateLegacyTracks());
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(2));
  FP_CHECK_EQ(library.getPlaylists().size(), 1u);
  FP_CHECK_EQ(library.getPlaylistTracks(1).size(), 1u);
  FP_CHECK_EQ(library.getPlayHistory(10).size(), 1u);
  FP_CHECK_EQ(jsonString(library.getTrack(trackId(library, legacyA))["title"]),
              std::string("Legacy A"));
  FP_CHECK_EQ(jsonString(library.getSetting("db.split_migration_done")),
              std::string("1"));

  // The copied rows are stored relative to the new library root, and the public
  // API returns the absolute path again.
  {
    fp::Db raw;
    FP_CHECK(raw.open(library.tracksPath(), &error));
    auto stmt = raw.prepare(
        "SELECT file_path FROM tracks WHERE title = 'Legacy A'", &error);
    FP_CHECK(stmt != nullptr);
    FP_CHECK(stmt->step(&error));
    FP_CHECK_EQ(stmt->columnText(0), std::string("legacy-a.mp3"));
    raw.close();
  }
  FP_CHECK_EQ(jsonString(library.getTrack(trackId(library, legacyA))["file_path"]),
              legacyA);

  // Second pass is a no-op because the tracks DB already has rows.
  FP_CHECK(library.migrateLegacyTracks());
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(2));

  // AUTOINCREMENT sequences were moved above the copied ids, so the next
  // imported row gets a fresh id (Database.swift:460-474).
  const std::string newTrack =
      (std::filesystem::path(libraryDir) / "new.mp3").string();
  insertTrack(library, "New", newTrack);
  const int64_t newId = trackId(library, newTrack);
  FP_CHECK(newId > 2);
  library.closeAll();
  fptest::removeDir(dir);
}

FP_TEST(library_normalize_clamps_legacy_history_rows) {
  TempLibrary temp("lib_normalize");
  insertTrack(temp.library, "Legacy", temp.path("legacy.mp3"), 120.0);
  const int64_t id = trackId(temp.library, temp.path("legacy.mp3"));
  const int64_t session = temp.library.playStart(id);
  FP_CHECK(session > 0);
  FP_CHECK(temp.library.playEnd(session, 60, 50));

  // Simulate a row written by a pre-clamp build (the DB layer has no raw
  // duration write): go through a second connection like the Swift test did.
  {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(temp.library.tracksPath(), &error));
    FP_CHECK(raw.exec("UPDATE play_history SET duration_seconds = 999", &error));
  }
  FP_CHECK(temp.library.normalizePlayHistoryDurations());
  const Json history = temp.library.getPlayHistory(10);
  FP_CHECK_EQ(history.size(), 1u);
  FP_CHECK_EQ(history.at(0)["duration_seconds"].asDouble(), 120.0);
  // The marker keeps the 100k-row scan off the next launch.
  FP_CHECK_EQ(jsonString(temp.library.getSetting("db.play_history_duration_clamped")),
              std::string("1"));
}
