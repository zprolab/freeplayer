// FreePlayer core — upgrade regression from the 2026-12-05 code review (P0).
//
// Released v1.x (through tag v1.3.1) created tracks.db with
// `CREATE TABLE IF NOT EXISTS` and NEVER wrote PRAGMA user_version, so a real
// shipped library arrives here as user_version = 0. Its tracks table lacks the
// columns that were added later (v1.1/v1.2 lacked the loudness/provenance
// columns, v1.3.x lacked loudness_*), and its path columns still hold absolute
// paths. The pre-fix core only migrated `user_version == 1`, then
// schema::applyTracks() stamped 2 on the untouched file: paths read as "",
// trackIdByPath() missed and every INSERT naming a missing column failed.
//
// The upgraded database is a v1.3.1 SHAPE, not a fake "current schema with
// version 1": the fixture below is the four CREATE TABLE statements + indexes
// from `v1.3.1:shell/Sources/Core/Database.swift`, followed by the same six
// `ALTER TABLE ... ADD COLUMN` statements that release executed (failures are
// ignored, exactly like the Swift shell, because most of those columns already
// existed in its base DDL). The effective v1.3.1 tracks table therefore has
// lrc_path/provenance/replaygain and does NOT have the loudness_* columns.
//
// Contract pinned by these tests:
//   * any user_version < kVersion (0 included) is upgraded: missing columns are
//     reconciled from the shipped DDL, absolute paths are rebased onto the
//     library root, and only then is kVersion stamped;
//   * a database the broken v2-alpha build already stamped 2 (missing columns,
//     absolute rows) is repaired too, but only values rooted under the current
//     library are rewritten — out-of-root/tampered values are left untouched;
//   * every upgrade is idempotent and keeps rows, playlists and history;
//   * a current-v2 database simply opens (no writes, no double conversion).

#include <algorithm>
#include <filesystem>
#include <string>
#include <vector>

#include "fp/db.hpp"
#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/schema.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
using fp::Json;

namespace {

std::string joinAll(std::initializer_list<std::string> parts) {
  fs::path result;
  for (const std::string& part : parts) result /= part;
  return result.string();
}

std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

std::string baseName(const std::string& path) {
  return fs::path(path).filename().string();
}

// ── raw SQLite helpers (deliberately bypass the Library boundary) ──────────

std::vector<std::string> columnsOf(fp::Db& db, const std::string& table) {
  std::vector<std::string> names;
  std::string error;
  auto stmt = db.prepare("PRAGMA table_info(\"" + table + "\")", &error);
  FP_CHECK(stmt != nullptr);
  while (stmt->step(&error)) names.push_back(stmt->columnText(1));
  return names;
}

std::vector<std::string> indexNames(fp::Db& db, const std::string& table) {
  std::vector<std::string> names;
  std::string error;
  auto stmt = db.prepare("PRAGMA index_list(\"" + table + "\")", &error);
  FP_CHECK(stmt != nullptr);
  while (stmt->step(&error)) names.push_back(stmt->columnText(1));
  return names;
}

bool contains(const std::vector<std::string>& values, const std::string& value) {
  return std::find(values.begin(), values.end(), value) != values.end();
}

std::vector<std::string> sorted(std::vector<std::string> values) {
  std::sort(values.begin(), values.end());
  return values;
}

/// Columns of the CURRENT schema, from a scratch database created by the same
/// applyTracks() the app runs. Used to assert column-set parity after upgrade
/// without hard-coding the expected list here (the DDL is the source of truth).
std::vector<std::string> currentColumns(const std::string& table) {
  const std::string dir = fptest::tempDir("mig_ref");
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(joinAll({dir, "tracks.db"}), &error));
  FP_CHECK(fp::schema::applyTracks(db, &error));
  std::vector<std::string> columns = columnsOf(db, table);
  db.close();
  fptest::removeDir(dir);
  return sorted(columns);
}

void checkColumnParity(const std::string& dbPath) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  for (const char* table : {"tracks", "play_history", "playlists", "playlist_tracks"}) {
    FP_CHECK_EQ(sorted(columnsOf(db, table)), currentColumns(table));
  }
  db.close();
}

/// Create a database at `dbPath` exactly like a released shell release did:
/// exec the DDL, then (for v1.3.x) run the unconditional ALTER TABLE statements
/// whose failures the shell ignored, and only afterwards set user_version (or
/// leave it at 0 like every released version did).
void createDatabase(const std::string& dbPath, const std::string& ddl,
                    int userVersion, bool applyV131Alters) {
  std::error_code ignored;
  fs::create_directories(fs::path(dbPath).parent_path(), ignored);
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  FP_CHECK(db.exec(ddl, &error));
  if (applyV131Alters) {
    // v1.3.1:shell/Sources/Core/Database.swift:292-301 — `_ = sqlite3_exec(...)`
    // so "duplicate column name" was ignored, and only lrc_path actually lands
    // on top of its base DDL.
    static const char* const kAlters[] = {
        "ALTER TABLE tracks ADD COLUMN replaygain_gain REAL DEFAULT 0",
        "ALTER TABLE tracks ADD COLUMN replaygain_peak REAL DEFAULT 0",
        "ALTER TABLE tracks ADD COLUMN lrc_path TEXT",
        "ALTER TABLE tracks ADD COLUMN meta_source TEXT",
        "ALTER TABLE tracks ADD COLUMN cover_source TEXT",
        "ALTER TABLE tracks ADD COLUMN lyrics_source TEXT",
    };
    for (const char* alter : kAlters) {
      std::string ignoredError;
      db.exec(alter, &ignoredError);
    }
  }
  FP_CHECK(fp::schema::setUserVersion(db, userVersion, &error));
  db.close();
}

int rawUserVersion(const std::string& dbPath) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  const int version = fp::schema::userVersion(db);
  db.close();
  return version;
}

int64_t rawCount(const std::string& dbPath, const std::string& table) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare("SELECT COUNT(*) AS c FROM " + table, &error);
  FP_CHECK(stmt != nullptr);
  FP_CHECK(stmt->step(&error));
  const int64_t count = stmt->columnInt64(0);
  stmt.reset();
  db.close();
  return count;
}

Json rawTrackRow(const std::string& dbPath, int64_t id) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare("SELECT * FROM tracks WHERE id = ?", &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, id);
  FP_CHECK(stmt->step(&error));
  Json row = stmt->rowJson();
  stmt.reset();
  db.close();
  return row;
}

std::string rawTextColumn(const std::string& dbPath, int64_t id,
                          const char* column) {
  const Json row = rawTrackRow(dbPath, id);
  if (!row.has(column) || !row[column].isString()) return std::string();
  return row[column].asString();
}

/// INSERT a track using only columns every v1.x release had (file_path,
/// cover_path and the descriptive fields), so the helper works against every
/// historical shape. Returns the new rowid.
int64_t insertLegacyTrack(const std::string& dbPath, const std::string& title,
                          const std::string& absolutePath,
                          const std::string& coverPath = std::string()) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare(
      "INSERT INTO tracks (title, artist, album, duration, file_path, file_name,"
      " file_format, cover_path) VALUES (?, 'Artist', 'Album', 100.0, ?, ?, 'mp3', ?)",
      &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, title);
  stmt->bind(2, absolutePath);
  stmt->bind(3, baseName(absolutePath));
  if (coverPath.empty()) {
    stmt->bindNull(4);
  } else {
    stmt->bind(4, coverPath);
  }
  FP_CHECK(stmt->run(&error));
  const int64_t id = db.lastInsertRowid();
  stmt.reset();
  db.close();
  return id;
}

int64_t insertLegacyPlaylist(const std::string& dbPath, const std::string& name) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare("INSERT INTO playlists (name, description) VALUES (?, 'desc')",
                         &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, name);
  FP_CHECK(stmt->run(&error));
  const int64_t id = db.lastInsertRowid();
  stmt.reset();
  db.close();
  return id;
}

void insertLegacyPlaylistTrack(const std::string& dbPath, int64_t playlistId,
                               int64_t trackId, int64_t position) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare(
      "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)",
      &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, playlistId);
  stmt->bind(2, trackId);
  stmt->bind(3, position);
  FP_CHECK(stmt->run(&error));
  stmt.reset();
  db.close();
}

void insertLegacyHistory(const std::string& dbPath, int64_t trackId) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare(
      "INSERT INTO play_history (track_id, started_at) VALUES (?, datetime('now'))",
      &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, trackId);
  FP_CHECK(stmt->run(&error));
  stmt.reset();
  db.close();
}

/// UPDATE one text column of a raw row without going through the Library.
void updateRawText(const std::string& dbPath, int64_t id, const char* column,
                   const std::string& value) {
  fp::Db db;
  std::string error;
  FP_CHECK(db.open(dbPath, &error));
  auto stmt = db.prepare("UPDATE tracks SET " + std::string(column) +
                             " = ? WHERE id = ?",
                         &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, value);
  stmt->bind(2, id);
  FP_CHECK(stmt->run(&error));
  stmt.reset();
  db.close();
}

Json makeTrack(const std::string& title, const std::string& absolutePath) {
  Json row = Json::object();
  row.set("title", Json::string(title));
  row.set("artist", Json::string("Artist"));
  row.set("album", Json::string("Album"));
  row.set("duration", Json::integer(100));
  row.set("file_path", Json::string(absolutePath));
  row.set("file_name", Json::string(baseName(absolutePath)));
  row.set("file_format", Json::string("mp3"));
  return row;
}

/// The CURRENT DDL with the two loudness column lines removed: exactly the
/// shape the broken v2-alpha build stamped as version 2 (it ran the DDL's
/// CREATE TABLE IF NOT EXISTS, which could not add the newer columns, and then
/// stamped kVersion unconditionally).
std::string currentDdlWithoutLoudness() {
  std::string ddl = fp::schema::kTracksSql;
  for (const char* line : {
           "\n loudness_lufs REAL, loudness_peak REAL,",
           "\n loudness_failed INTEGER DEFAULT 0, loudness_measured_at DATETIME,",
       }) {
    const size_t at = ddl.find(line);
    FP_CHECK(at != std::string::npos);
    ddl.erase(at, std::string(line).size());
  }
  FP_CHECK(ddl.find("loudness_lufs") == std::string::npos);
  FP_CHECK(ddl.find("loudness_failed") == std::string::npos);
  return ddl;
}

// v1.3.1:shell/Sources/Core/Database.swift:249-285, verbatim: four CREATE TABLE
// statements + indexes, tracks WITHOUT the loudness columns (they did not exist
// yet; lrc_path is still added by the ALTER pass above, like the release did).
const char* const kV131TracksDdl = R"FPDDL(
CREATE TABLE IF NOT EXISTS tracks (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 title TEXT NOT NULL, artist TEXT DEFAULT 'Unknown Artist',
 album TEXT DEFAULT 'Unknown Album', track_number INTEGER, disc_number INTEGER,
 genre TEXT, year INTEGER, duration REAL NOT NULL DEFAULT 0,
 file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER DEFAULT 0,
 file_format TEXT, bitrate INTEGER, sample_rate INTEGER, channels INTEGER,
 cover_path TEXT, replaygain_gain REAL DEFAULT 0, replaygain_peak REAL DEFAULT 0,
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
)FPDDL";

// An OLDER-than-any-shipped-base shape: the v1.3.1 tracks DDL with replaygain_*,
// meta_source, cover_source, lyrics_source and lrc_path removed (the union of
// every column later releases added). Built from the same four tables/indexes.
// Proves the reconcile is data-driven over the current DDL instead of a one-off
// diff for v1.3.1.
const char* const kOlderTracksDdl = R"FPDDL(
CREATE TABLE IF NOT EXISTS tracks (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 title TEXT NOT NULL, artist TEXT DEFAULT 'Unknown Artist',
 album TEXT DEFAULT 'Unknown Album', track_number INTEGER, disc_number INTEGER,
 genre TEXT, year INTEGER, duration REAL NOT NULL DEFAULT 0,
 file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER DEFAULT 0,
 file_format TEXT, bitrate INTEGER, sample_rate INTEGER, channels INTEGER,
 cover_path TEXT,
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
)FPDDL";

/// A v1.3.1-shaped library directory ready for openTracks(): tracks.db has the
/// old DDL and user_version = 0, exactly like a shipped 1.x library upgraded by
/// this build.
struct LegacyLibrary {
  std::string dir;
  std::string root;
  std::string dbPath;

  explicit LegacyLibrary(const std::string& tag, bool olderShape = false)
      : dir(fptest::tempDir(tag)),
        root(joinAll({dir, "library"})),
        dbPath(joinAll({root, "tracks.db"})) {
    createDatabase(dbPath, olderShape ? kOlderTracksDdl : kV131TracksDdl, 0,
                   /*applyV131Alters=*/!olderShape);
  }
  ~LegacyLibrary() { fptest::removeDir(dir); }

  std::string absolute(const std::string& relative) const {
    // make_preferred(): the relative part may carry '/', while the Library
    // API always emits the host separator.
    fs::path joined = fs::path(root) / relative;
    joined.make_preferred();
    return joined.string();
  }
};

}  // namespace

// ── 1. released v1.3.1 library: columns + paths + data all repaired ───────

FP_TEST(migration_v131_database_upgrades_and_preserves_data) {
  LegacyLibrary legacy("mig_v131");
  const std::string song = legacy.absolute("Artist/Album/Song.mp3");
  const std::string cover = legacy.absolute("Artist/Album/.covers/cover.jpg");
  const std::string lrc = legacy.absolute("Artist/Album/Song.lrc");
  const int64_t trackId = insertLegacyTrack(legacy.dbPath, "Song", song, cover);
  updateRawText(legacy.dbPath, trackId, "lrc_path", lrc);
  const int64_t playlistId = insertLegacyPlaylist(legacy.dbPath, "Favourites");
  insertLegacyPlaylistTrack(legacy.dbPath, playlistId, trackId, 0);
  insertLegacyHistory(legacy.dbPath, trackId);

  // The fixture really is a shipped v1.3.1 database: unversioned, lrc_path
  // present (added by the release's ALTER), loudness columns absent.
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), 0);
  {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(legacy.dbPath, &error));
    const std::vector<std::string> columns = columnsOf(raw, "tracks");
    FP_CHECK(contains(columns, "lrc_path"));
    FP_CHECK(contains(columns, "replaygain_gain"));
    FP_CHECK(contains(columns, "meta_source"));
    FP_CHECK(!contains(columns, "loudness_lufs"));
    FP_CHECK(!contains(columns, "loudness_failed"));
    raw.close();
  }
  FP_CHECK_EQ(rawCount(legacy.dbPath, "tracks"), 1);
  FP_CHECK_EQ(rawCount(legacy.dbPath, "playlists"), 1);
  FP_CHECK_EQ(rawCount(legacy.dbPath, "playlist_tracks"), 1);
  FP_CHECK_EQ(rawCount(legacy.dbPath, "play_history"), 1);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "file_path"), song);

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(legacy.dbPath, &error));

  // Schema: current version and the full current column set, indexes intact.
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  checkColumnParity(legacy.dbPath);
  {
    fp::Db raw;
    FP_CHECK(raw.open(legacy.dbPath, &error));
    const std::vector<std::string> indexes = indexNames(raw, "tracks");
    FP_CHECK(contains(indexes, "idx_tracks_year"));
    FP_CHECK(contains(indexes, "idx_tracks_artist_album"));
    FP_CHECK(contains(indexes, "idx_tracks_file_path"));
    raw.close();
  }

  // Rows preserved; paths relative on disk, absolute through the API.
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(1));
  FP_CHECK_EQ(rawCount(legacy.dbPath, "playlists"), 1);
  FP_CHECK_EQ(rawCount(legacy.dbPath, "playlist_tracks"), 1);
  FP_CHECK_EQ(rawCount(legacy.dbPath, "play_history"), 1);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "file_path"),
              std::string("Artist/Album/Song.mp3"));
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "cover_path"),
              std::string("Artist/Album/.covers/cover.jpg"));
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "lrc_path"),
              std::string("Artist/Album/Song.lrc"));
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["file_path"]), song);
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["cover_path"]), cover);
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["lrc_path"]), lrc);
  FP_CHECK_EQ(library.trackIdByPath(song), trackId);
  FP_CHECK_EQ(library.trackIdByPath(legacy.absolute("Artist/Album/Missing.mp3")),
              static_cast<int64_t>(0));

  // The columns that used to be missing now accept writes: the import upsert
  // (which references loudness_* in its ON CONFLICT clause) and loudness
  // bookkeeping both work.
  bool inserted = true;
  Json rescan = makeTrack("Song", song);
  rescan.set("loudness_lufs", Json::real(-14.5));
  rescan.set("loudness_peak", Json::real(0.9));
  rescan.set("loudness_failed", Json::integer(0));
  FP_CHECK(library.upsertTrack(rescan, &inserted));
  FP_CHECK(!inserted);
  FP_CHECK(library.updateLoudness(trackId, -14.5, 0.9));
  Json status = library.loudnessStatus();
  FP_CHECK_EQ(status.getInt64("total"), static_cast<int64_t>(1));
  FP_CHECK_EQ(status.getInt64("measured"), static_cast<int64_t>(1));
  FP_CHECK_EQ(status.getInt64("pending"), static_cast<int64_t>(0));
  FP_CHECK_EQ(status.getInt64("failed"), static_cast<int64_t>(0));

  const std::string song2 = legacy.absolute("Artist/Album/Song2.mp3");
  Json row2 = makeTrack("Song2", song2);
  row2.set("loudness_lufs", Json::real(-10.0));
  row2.set("loudness_peak", Json::real(0.5));
  bool inserted2 = false;
  FP_CHECK(library.upsertTrack(row2, &inserted2));
  FP_CHECK(inserted2);
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(2));
  status = library.loudnessStatus();
  FP_CHECK_EQ(status.getInt64("total"), static_cast<int64_t>(2));
  FP_CHECK_EQ(status.getInt64("measured"), static_cast<int64_t>(1));
  FP_CHECK_EQ(status.getInt64("pending"), static_cast<int64_t>(1));

  // Playlists and history survive and still resolve to absolute paths.
  const Json playlists = library.getPlaylists();
  FP_CHECK_EQ(playlists.size(), static_cast<size_t>(1));
  FP_CHECK_EQ(playlists.at(0).getInt64("id"), playlistId);
  const Json playlistTracks = library.getPlaylistTracks(playlistId);
  FP_CHECK_EQ(playlistTracks.size(), static_cast<size_t>(1));
  FP_CHECK_EQ(jsonString(playlistTracks.at(0)["file_path"]), song);
  const Json history = library.getPlayHistory(10);
  FP_CHECK_EQ(history.size(), static_cast<size_t>(1));
  FP_CHECK_EQ(jsonString(history.at(0)["file_path"]), song);

  library.closeAll();
}

// ── 2. re-open is idempotent ──────────────────────────────────────────────

FP_TEST(migration_v131_reopen_is_idempotent) {
  LegacyLibrary legacy("mig_reopen");
  const std::string song = legacy.absolute("Artist/Song.mp3");
  const int64_t trackId = insertLegacyTrack(legacy.dbPath, "Song", song);
  insertLegacyHistory(legacy.dbPath, trackId);

  {
    fp::Library library;
    std::string error;
    FP_CHECK(library.openTracks(legacy.dbPath, &error));
    FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "file_path"),
                std::string("Artist/Song.mp3"));
  }
  // Second open: already current, so the migration must not run again and must
  // not double-convert the relative row.
  {
    fp::Library library;
    std::string error;
    FP_CHECK(library.openTracks(legacy.dbPath, &error));
    FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
    checkColumnParity(legacy.dbPath);
    FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "file_path"),
                std::string("Artist/Song.mp3"));
    FP_CHECK_EQ(jsonString(library.getTrack(trackId)["file_path"]), song);
    FP_CHECK_EQ(library.trackIdByPath(song), trackId);
    FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(1));
    FP_CHECK_EQ(library.getPlayHistory(10).size(), static_cast<size_t>(1));
    const Json status = library.loudnessStatus();
    FP_CHECK_EQ(status.getInt64("total"), static_cast<int64_t>(1));
    FP_CHECK_EQ(status.getInt64("pending"), static_cast<int64_t>(1));
  }
}

// ── 3. older shape missing replaygain/lrc/provenance columns ──────────────

FP_TEST(migration_older_shape_missing_columns_are_reconciled) {
  LegacyLibrary legacy("mig_older", /*olderShape=*/true);
  const std::string song = legacy.absolute("Album/Song.mp3");
  const std::string cover = legacy.absolute("Album/cover.jpg");
  const int64_t trackId = insertLegacyTrack(legacy.dbPath, "Song", song, cover);
  {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(legacy.dbPath, &error));
    const std::vector<std::string> columns = columnsOf(raw, "tracks");
    for (const char* missing : {"replaygain_gain", "replaygain_peak", "lrc_path",
                                "meta_source", "cover_source", "lyrics_source",
                                "loudness_lufs", "loudness_failed"}) {
      FP_CHECK(!contains(columns, missing));
    }
    raw.close();
  }

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(legacy.dbPath, &error));
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  checkColumnParity(legacy.dbPath);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "file_path"),
              std::string("Album/Song.mp3"));
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["file_path"]), song);

  // The reconciled columns are usable, not just present.
  const std::string lrc = legacy.absolute("Album/Song.lrc");
  FP_CHECK(library.setTrackLrc(trackId, Json::string(lrc), Json::string("plugin")));
  FP_CHECK_EQ(jsonString(library.trackLrc(trackId)), lrc);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, trackId, "lrc_path"),
              std::string("Album/Song.lrc"));
  const Json source = library.trackLyricsSource(trackId);
  FP_CHECK_EQ(jsonString(source), std::string("plugin"));
  FP_CHECK(library.setTrackMetaSource(trackId, Json::string("user")));
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["meta_source"]),
              std::string("user"));
  FP_CHECK(library.setTrackCover(trackId, Json::string(cover), Json::string("file")));
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["cover_source"]),
              std::string("file"));

  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack("Song (rescan)", song), &inserted));
  FP_CHECK(!inserted);
  const Json status = library.loudnessStatus();
  FP_CHECK_EQ(status.getInt64("total"), static_cast<int64_t>(1));
  FP_CHECK_EQ(status.getInt64("pending"), static_cast<int64_t>(1));
  FP_CHECK(library.updateLoudness(trackId, -18.0, 0.7));
  FP_CHECK_EQ(library.loudnessStatus().getInt64("measured"), static_cast<int64_t>(1));
}

// ── 4. broken v2-alpha database: reconcile + repair, leave outsiders alone ──

FP_TEST(migration_v2_stamped_broken_database_is_repaired) {
  LegacyLibrary legacy("mig_v2broken");
  // A v2-alpha database: stamped 2, current-minus-loudness DDL, absolute rows.
  {
    std::error_code ignored;
    fs::remove(legacy.dbPath, ignored);
    createDatabase(legacy.dbPath, currentDdlWithoutLoudness(),
                   fp::schema::kVersion, /*applyV131Alters=*/false);
  }
  const std::string inside = legacy.absolute("Inside/Song.mp3");
  const std::string insideCover = legacy.absolute("Inside/cover.jpg");
  const std::string insideLrc = legacy.absolute("Inside/Song.lrc");
  const int64_t insideId = insertLegacyTrack(legacy.dbPath, "Inside", inside,
                                             insideCover);
  updateRawText(legacy.dbPath, insideId, "lrc_path", insideLrc);
  // Out-of-root absolute rows: a v2 file is not ours to reinterpret, so these
  // must survive byte-for-byte (the read path treats them as missing).
  const std::string outside = joinAll({legacy.dir, "elsewhere", "Gone.mp3"});
  const std::string outsideCover = joinAll({legacy.dir, "elsewhere", "gone.jpg"});
  const std::string outsideLrc = joinAll({legacy.dir, "elsewhere", "gone.lrc"});
  const int64_t outsideId = insertLegacyTrack(legacy.dbPath, "Outside", outside,
                                              outsideCover);
  updateRawText(legacy.dbPath, outsideId, "lrc_path", outsideLrc);
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, insideId, "file_path"), inside);

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(legacy.dbPath, &error));
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  checkColumnParity(legacy.dbPath);

  // In-root rows are repaired to relative; the API returns them absolute.
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, insideId, "file_path"),
              std::string("Inside/Song.mp3"));
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, insideId, "cover_path"),
              std::string("Inside/cover.jpg"));
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, insideId, "lrc_path"),
              std::string("Inside/Song.lrc"));
  FP_CHECK_EQ(jsonString(library.getTrack(insideId)["file_path"]), inside);
  FP_CHECK_EQ(jsonString(library.getTrack(insideId)["lrc_path"]), insideLrc);
  FP_CHECK_EQ(library.trackIdByPath(inside), insideId);

  // Out-of-root rows are untouched on disk and read as missing, not rebased.
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, outsideId, "file_path"), outside);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, outsideId, "cover_path"), outsideCover);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, outsideId, "lrc_path"), outsideLrc);
  FP_CHECK_EQ(jsonString(library.getTrack(outsideId)["file_path"]), std::string());
  FP_CHECK(library.getTrack(outsideId)["cover_path"].isNull());
  FP_CHECK(library.getTrack(outsideId)["lrc_path"].isNull());
  FP_CHECK_EQ(library.trackIdByPath(outside), static_cast<int64_t>(0));

  // Missing columns are present and writable again.
  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack("Inside (rescan)", inside), &inserted));
  FP_CHECK(!inserted);
  FP_CHECK(library.updateLoudness(insideId, -12.0, 0.8));
  const Json status = library.loudnessStatus();
  FP_CHECK_EQ(status.getInt64("total"), static_cast<int64_t>(2));
  FP_CHECK_EQ(status.getInt64("measured"), static_cast<int64_t>(1));
  FP_CHECK_EQ(status.getInt64("pending"), static_cast<int64_t>(1));
  library.closeAll();

  // Re-opening a repaired database changes nothing else.
  {
    fp::Library reopened;
    FP_CHECK(reopened.openTracks(legacy.dbPath, &error));
    FP_CHECK_EQ(rawTextColumn(legacy.dbPath, insideId, "file_path"),
                std::string("Inside/Song.mp3"));
    FP_CHECK_EQ(rawTextColumn(legacy.dbPath, outsideId, "file_path"), outside);
    FP_CHECK_EQ(jsonString(reopened.getTrack(insideId)["file_path"]), inside);
    FP_CHECK_EQ(reopened.trackCount(), static_cast<int64_t>(2));
  }
}

// ── 5. empty unversioned legacy database opens cleanly ────────────────────

FP_TEST(migration_empty_legacy_database_opens) {
  LegacyLibrary legacy("mig_empty");
  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(legacy.dbPath, &error));
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  checkColumnParity(legacy.dbPath);
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(0));
  const Json status = library.loudnessStatus();
  for (const char* key : {"total", "measured", "pending", "failed"}) {
    FP_CHECK_EQ(status.getInt64(key), static_cast<int64_t>(0));
  }
  FP_CHECK_EQ(library.getPlaylists().size(), static_cast<size_t>(0));
  FP_CHECK_EQ(library.getPlayHistory(10).size(), static_cast<size_t>(0));

  // The empty database is fully usable afterwards.
  const std::string song = legacy.absolute("Song.mp3");
  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack("Song", song), &inserted));
  FP_CHECK(inserted);
  FP_CHECK_EQ(jsonString(library.getTrack(1)["file_path"]), song);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, 1, "file_path"), std::string("Song.mp3"));
}

// ── 6. switchTracks() upgrades an existing legacy library too ─────────────

FP_TEST(migration_switch_tracks_upgrades_legacy_library) {
  const std::string dir = fptest::tempDir("mig_switch");
  const std::string firstRoot = joinAll({dir, "first"});
  const std::string secondRoot = joinAll({dir, "second"});
  const std::string secondDb = joinAll({secondRoot, "tracks.db"});
  createDatabase(secondDb, kV131TracksDdl, 0, /*applyV131Alters=*/true);
  const std::string song = joinAll({secondRoot, "Album", "Song.mp3"});
  const int64_t trackId = insertLegacyTrack(secondDb, "Song", song);

  std::string error;
  fp::Library library;
  FP_CHECK(library.openConfig(joinAll({firstRoot, "config.db"}), &error));
  FP_CHECK(library.openTracks(joinAll({firstRoot, "tracks.db"}), &error));
  FP_CHECK(library.switchTracks(secondRoot, &error));
  FP_CHECK_EQ(rawUserVersion(secondDb), fp::schema::kVersion);
  FP_CHECK_EQ(rawTextColumn(secondDb, trackId, "file_path"),
              std::string("Album/Song.mp3"));
  FP_CHECK_EQ(jsonString(library.getTrack(trackId)["file_path"]), song);
  FP_CHECK_EQ(library.trackIdByPath(song), trackId);
  library.closeAll();
  fptest::removeDir(dir);
}

// ── 7. already-relative rows are tolerated by the pre-v2 migration ────────

FP_TEST(migration_unversioned_relative_rows_are_left_alone) {
  LegacyLibrary legacy("mig_rel");
  // Some dev builds wrote relative rows without ever stamping a version; the
  // migration must skip them instead of treating them as untranslatable.
  const std::string relative = "Rel/Song.mp3";
  const int64_t relativeId = insertLegacyTrack(legacy.dbPath, "Relative", relative);
  const std::string absolute = legacy.absolute("Abs/Song.mp3");
  const int64_t absoluteId = insertLegacyTrack(legacy.dbPath, "Absolute", absolute);

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(legacy.dbPath, &error));
  FP_CHECK_EQ(rawUserVersion(legacy.dbPath), fp::schema::kVersion);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, relativeId, "file_path"), relative);
  FP_CHECK_EQ(rawTextColumn(legacy.dbPath, absoluteId, "file_path"),
              std::string("Abs/Song.mp3"));
  FP_CHECK_EQ(jsonString(library.getTrack(relativeId)["file_path"]),
              legacy.absolute(relative));
  FP_CHECK_EQ(jsonString(library.getTrack(absoluteId)["file_path"]), absolute);
  FP_CHECK_EQ(library.trackIdByPath(legacy.absolute(relative)), relativeId);
  FP_CHECK_EQ(library.trackIdByPath(absolute), absoluteId);
}
