// FreePlayer core — D6 stored-path portability (tracks.db travels with the
// library directory, e.g. an external drive opened on macOS and Windows).
//
// Contract pinned here:
//   * raw tracks.db rows store file_path/cover_path/lrc_path RELATIVE to the
//     library root, '/'-separated, so moving the drive or opening it on another
//     OS does not break every track;
//   * the public Library API stays ABSOLUTE (renderer, media:// handler, import
//     pipeline and media helpers all speak absolute host paths);
//   * a v1 database (absolute rows) is migrated once, transactionally, to v2;
//   * stored values that would escape the library read as missing instead of
//     throwing or being rebased outside the root.

#include <filesystem>
#include <string>
#include <vector>

#include "fp/db.hpp"
#include "fp/library.hpp"
#include "fp/schema.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
using fp::Json;

namespace {

std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

/// Native-separator join, so the same expectations hold on a Windows test run
/// (fp::paths always emits the host's separator, not '/'). 
std::string joinAll(std::initializer_list<std::string> parts) {
  fs::path result;
  for (const std::string& part : parts) result /= part;
  return result.string();
}

/// Native absolute join for a library-root child path. make_preferred() turns
/// the '/' inside the relative part into '\' on Windows; without it the
/// expected value would be mixed-separator while fp::paths always emits the
/// host's separator.
std::string underRoot(const std::string& root, const std::string& relative) {
  fs::path result = fs::path(root) / relative;
  result.make_preferred();
  return result.string();
}

/// Temp library whose tracks DB is at <root>/tracks.db, so `root` is the
/// library root the boundary derives. Fixtures therefore pass `absolute(...)`
/// values: anything outside `root` is "outside the library".
struct PathLibrary {
  std::string root;
  fp::Library library;

  explicit PathLibrary(const std::string& tag) {
    root = fptest::tempDir(tag);
    std::string error;
    FP_CHECK(library.openConfig(root + "/config.db", &error));
    FP_CHECK(library.openTracks(root + "/tracks.db", &error));
  }
  ~PathLibrary() {
    library.closeAll();
    fptest::removeDir(root);
  }

  std::string absolute(const std::string& relative) const {
    return underRoot(root, relative);
  }
};

Json makeTrack(const std::string& title, const std::string& absolutePath,
               double duration = 100.0) {
  Json row = Json::object();
  row.set("title", Json::string(title));
  row.set("artist", Json::string("Artist"));
  row.set("album", Json::string("Album"));
  row.set("duration", Json::real(duration));
  row.set("file_path", Json::string(absolutePath));
  row.set("file_name", Json::string(fs::path(absolutePath).filename().string()));
  row.set("file_format", Json::string("mp3"));
  return row;
}

int64_t insertTrack(fp::Library& library, const std::string& title,
                    const std::string& absolutePath) {
  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack(title, absolutePath), &inserted));
  const int64_t id = library.trackIdByPath(absolutePath);
  FP_CHECK(id > 0);
  return id;
}

/// One raw `SELECT *` row from the library's own tracks DB, escaping the Library
/// boundary on purpose (this is what the DB actually stores).
Json rawRow(fp::Library& library, int64_t id) {
  fp::Db raw;
  std::string error;
  FP_CHECK(raw.open(library.tracksPath(), &error));
  auto stmt = raw.prepare("SELECT * FROM tracks WHERE id = ?", &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, id);
  FP_CHECK(stmt->step(&error));
  Json row = stmt->rowJson();
  raw.close();
  return row;
}

std::string rawColumn(fp::Library& library, int64_t id, const char* column) {
  const Json row = rawRow(library, id);
  if (!row.has(column) || !row[column].isString()) return std::string();
  return row[column].asString();
}

int rawUserVersion(fp::Library& library) {
  fp::Db raw;
  std::string error;
  FP_CHECK(raw.open(library.tracksPath(), &error));
  const int version = fp::schema::userVersion(raw);
  raw.close();
  return version;
}

/// Create a tracks DB at `dbPath` with the shipping schema but the historical
/// schema version 1, exactly like a library written before D6.
void createV1Database(const std::string& dbPath) {
  std::error_code ignored;
  fs::create_directories(fs::path(dbPath).parent_path(), ignored);
  fp::Db raw;
  std::string error;
  FP_CHECK(raw.open(dbPath, &error));
  FP_CHECK(raw.exec(fp::schema::kTracksSql, &error));
  FP_CHECK(raw.exec("PRAGMA user_version=1;", &error));
  raw.close();
}

/// Raw INSERT into a tracks DB (bypasses the Library boundary). Empty cover/lrc
/// strings are stored as NULL.
int64_t insertRawTrack(const std::string& dbPath, const std::string& title,
                       const std::string& filePath,
                       const std::string& coverPath = std::string(),
                       const std::string& lrcPath = std::string()) {
  fp::Db raw;
  std::string error;
  FP_CHECK(raw.open(dbPath, &error));
  auto stmt = raw.prepare(
      "INSERT INTO tracks (title, file_path, file_name, cover_path, lrc_path)"
      " VALUES (?, ?, ?, ?, ?)",
      &error);
  FP_CHECK(stmt != nullptr);
  stmt->bind(1, title);
  stmt->bind(2, filePath);
  stmt->bind(3, fs::path(filePath).filename().string());
  if (coverPath.empty()) {
    stmt->bindNull(4);
  } else {
    stmt->bind(4, coverPath);
  }
  if (lrcPath.empty()) {
    stmt->bindNull(5);
  } else {
    stmt->bind(5, lrcPath);
  }
  FP_CHECK(stmt->run(&error));
  const int64_t id = raw.lastInsertRowid();
  raw.close();
  return id;
}

}  // namespace

// ── 1. new database: relative on disk, absolute through the API ────────────

FP_TEST(stored_paths_new_db_stores_relative_and_reads_absolute) {
  PathLibrary temp("stored_new");
  const std::string absolute = temp.absolute("Artist/Album/Song.mp3");
  const int64_t id = insertTrack(temp.library, "Song", absolute);

  // Raw SQLite row: relative, '/' separated, no leading separator.
  FP_CHECK_EQ(rawColumn(temp.library, id, "file_path"),
              std::string("Artist/Album/Song.mp3"));
  // Public API: absolute again.
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["file_path"]), absolute);
  const Json rows = temp.library.getAllTracks("", "imported_at", "ASC");
  FP_CHECK_EQ(rows.size(), 1u);
  FP_CHECK_EQ(jsonString(rows.at(0)["file_path"]), absolute);

  // Re-importing the same absolute path conflicts with the same stored row
  // (the UNIQUE(file_path) upsert still works across the translation).
  bool inserted = true;
  FP_CHECK(temp.library.upsertTrack(makeTrack("Song (rescan)", absolute), &inserted));
  FP_CHECK(!inserted);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
}

// ── 2. cover / lrc columns round-trip the same way ─────────────────────────

FP_TEST(stored_paths_cover_and_lrc_round_trip) {
  PathLibrary temp("stored_media");
  const std::string song = temp.absolute("Artist/Album/Song.mp3");
  const int64_t id = insertTrack(temp.library, "Song", song);
  const std::string cover = temp.absolute("Artist/Album/.covers/cover.jpg");
  const std::string lrc = temp.absolute("Artist/Album/Song.lrc");
  FP_CHECK(temp.library.setTrackCover(id, Json::string(cover), Json::string("file")));
  FP_CHECK(temp.library.setTrackLrc(id, Json::string(lrc), Json::string("plugin")));

  FP_CHECK_EQ(rawColumn(temp.library, id, "cover_path"),
              std::string("Artist/Album/.covers/cover.jpg"));
  FP_CHECK_EQ(rawColumn(temp.library, id, "lrc_path"),
              std::string("Artist/Album/Song.lrc"));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_path"]), cover);
  FP_CHECK_EQ(jsonString(temp.library.trackLrc(id)), lrc);

  // Clearing still writes NULL, not "".
  FP_CHECK(temp.library.setTrackCover(id, Json()));
  FP_CHECK(temp.library.setTrackLrc(id, Json()));
  FP_CHECK(rawRow(temp.library, id)["cover_path"].isNull());
  FP_CHECK(rawRow(temp.library, id)["lrc_path"].isNull());
  FP_CHECK(temp.library.getTrack(id)["cover_path"].isNull());
  FP_CHECK(temp.library.trackLrc(id).isNull());
}

// ── 3. v1 -> v2 migration of absolute rows ─────────────────────────────────

FP_TEST(stored_paths_migrates_v1_absolute_rows) {
  const std::string dir = fptest::tempDir("stored_migrate");
  const std::string libraryRoot = joinAll({dir, "library"});
  const std::string dbPath = joinAll({libraryRoot, "tracks.db"});
  // A v1 library: absolute rows, no idea the schema version is about to change.
  createV1Database(dbPath);
  const std::string song = joinAll({libraryRoot, "Artist", "Album", "Song.mp3"});
  const std::string cover =
      joinAll({libraryRoot, "Artist", "Album", ".covers", "cover.jpg"});
  const std::string lrc = joinAll({libraryRoot, "Artist", "Album", "Song.lrc"});
  const int64_t id = insertRawTrack(dbPath, "Song", song, cover, lrc);
  const std::string other = joinAll({libraryRoot, "Other", "Song.mp3"});
  const int64_t otherId = insertRawTrack(dbPath, "Other", other);

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(dbPath, &error));
  FP_CHECK_EQ(fp::schema::kVersion, 2);
  FP_CHECK_EQ(rawUserVersion(library), 2);

  // Every absolute path became relative.
  FP_CHECK_EQ(rawColumn(library, id, "file_path"),
              std::string("Artist/Album/Song.mp3"));
  FP_CHECK_EQ(rawColumn(library, id, "cover_path"),
              std::string("Artist/Album/.covers/cover.jpg"));
  FP_CHECK_EQ(rawColumn(library, id, "lrc_path"),
              std::string("Artist/Album/Song.lrc"));
  FP_CHECK_EQ(rawColumn(library, otherId, "file_path"), std::string("Other/Song.mp3"));

  // The public API returns absolute paths for the migrated rows.
  FP_CHECK_EQ(jsonString(library.getTrack(id)["file_path"]), song);
  FP_CHECK_EQ(jsonString(library.getTrack(id)["cover_path"]), cover);
  FP_CHECK_EQ(jsonString(library.trackLrc(id)), lrc);
  FP_CHECK_EQ(jsonString(library.getTrack(otherId)["file_path"]), other);
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(2));
  library.closeAll();
  fptest::removeDir(dir);
}

// ── 4. migration is idempotent ─────────────────────────────────────────────

FP_TEST(stored_paths_migration_is_idempotent) {
  const std::string dir = fptest::tempDir("stored_idempotent");
  const std::string libraryRoot = joinAll({dir, "library"});
  const std::string dbPath = joinAll({libraryRoot, "tracks.db"});
  createV1Database(dbPath);
  const std::string song = joinAll({libraryRoot, "Artist", "Album", "Song.mp3"});
  const int64_t id = insertRawTrack(dbPath, "Song", song,
                                    joinAll({libraryRoot, "Artist", "Album", "cover.jpg"}));

  {
    fp::Library library;
    std::string error;
    FP_CHECK(library.openTracks(dbPath, &error));
    FP_CHECK_EQ(rawColumn(library, id, "file_path"),
                std::string("Artist/Album/Song.mp3"));
  }
  // Open the same database again through the Library: it is already v2, so the
  // migration must not run and must not double-convert anything.
  {
    fp::Library library;
    std::string error;
    FP_CHECK(library.openTracks(dbPath, &error));
    FP_CHECK_EQ(rawUserVersion(library), 2);
    FP_CHECK_EQ(rawColumn(library, id, "file_path"),
                std::string("Artist/Album/Song.mp3"));
    FP_CHECK_EQ(rawColumn(library, id, "cover_path"),
                std::string("Artist/Album/cover.jpg"));
    FP_CHECK_EQ(jsonString(library.getTrack(id)["file_path"]), song);
    FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(1));
  }
  fptest::removeDir(dir);
}

// ── 5. a legacy row outside the root becomes missing, others migrate ───────

FP_TEST(stored_paths_migration_marks_outside_rows_missing) {
  const std::string dir = fptest::tempDir("stored_outside");
  const std::string libraryRoot = joinAll({dir, "library"});
  const std::string dbPath = joinAll({libraryRoot, "tracks.db"});
  createV1Database(dbPath);
  const std::string inside = joinAll({libraryRoot, "Inside", "Song.mp3"});
  const std::string outside = joinAll({dir, "SomewhereElse", "Gone.mp3"});
  const int64_t insideId = insertRawTrack(dbPath, "Inside", inside);
  const int64_t outsideId = insertRawTrack(dbPath, "Outside", outside,
                                           joinAll({dir, "SomewhereElse", "cover.jpg"}));
  const int64_t rootId = insertRawTrack(dbPath, "Root", libraryRoot);

  fp::Library library;
  std::string error;
  FP_CHECK(library.openTracks(dbPath, &error));  // must not throw/fail

  // The out-of-root row is marked missing, not rebased and not deleted.
  FP_CHECK_EQ(rawColumn(library, outsideId, "file_path"), std::string());
  FP_CHECK(rawRow(library, outsideId)["cover_path"].isNull());
  FP_CHECK_EQ(jsonString(library.getTrack(outsideId)["file_path"]), std::string());
  FP_CHECK(library.getTrack(outsideId)["cover_path"].isNull());
  // The root directory itself is never a track path either. file_path is
  // UNIQUE NOT NULL, so only one row can become "": the second out-of-root row
  // keeps its legacy absolute value (which also reads as missing) instead of
  // failing the migration or deleting user rows.
  const std::string rootStored = rawColumn(library, rootId, "file_path");
  FP_CHECK(rootStored.empty() || rootStored == libraryRoot);
  FP_CHECK_EQ(jsonString(library.getTrack(rootId)["file_path"]), std::string());

  // The row under the root migrated normally.
  FP_CHECK_EQ(rawColumn(library, insideId, "file_path"), std::string("Inside/Song.mp3"));
  FP_CHECK_EQ(jsonString(library.getTrack(insideId)["file_path"]), inside);
  FP_CHECK_EQ(library.trackCount(), static_cast<int64_t>(3));
  library.closeAll();
  fptest::removeDir(dir);
}

// ── 6. absolute inputs match the relative rows ─────────────────────────────

FP_TEST(stored_paths_lookups_accept_absolute_paths) {
  PathLibrary temp("stored_lookup");
  const std::string song = temp.absolute("Artist/Song.mp3");
  const std::string cover = temp.absolute("Artist/.covers/cover.jpg");
  const int64_t id = insertTrack(temp.library, "Song", song);
  FP_CHECK(temp.library.setTrackCover(id, Json::string(cover), Json::string("file")));

  FP_CHECK_EQ(temp.library.trackIdByPath(song), id);
  FP_CHECK_EQ(temp.library.trackIdByPath(temp.absolute("Artist/Missing.mp3")),
              static_cast<int64_t>(0));
  // An absolute path outside the library can never name a stored relative row.
  FP_CHECK_EQ(temp.library.trackIdByPath(joinAll({temp.root, "../outside.mp3"})),
              static_cast<int64_t>(0));
  FP_CHECK_EQ(temp.library.countTracksWithCover(cover), static_cast<int64_t>(1));
  FP_CHECK_EQ(temp.library.countTracksWithCover(temp.absolute("Artist/other.jpg")),
              static_cast<int64_t>(0));
}

// ── 7. tampered / escaping stored values read as missing ───────────────────

FP_TEST(stored_paths_reject_tampered_stored_values) {
  PathLibrary temp("stored_tampered");
  const std::string song = temp.absolute("Song.mp3");
  const int64_t id = insertTrack(temp.library, "Song", song);

  // Simulate a tampered/foreign tracks.db: a relative escape and an absolute
  // stored value. Both must read as missing ("" / null), never throw and never
  // be rebased outside the library.
  {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(temp.library.tracksPath(), &error));
    FP_CHECK(raw.exec("UPDATE tracks SET file_path = '../escape.mp3',"
                      " cover_path = '../evil.jpg', lrc_path = '/etc/passwd'"
                      " WHERE id = " + std::to_string(id),
                      &error));
  }
  const Json track = temp.library.getTrack(id);
  FP_CHECK_EQ(jsonString(track["file_path"]), std::string());
  FP_CHECK(track["cover_path"].isNull());
  FP_CHECK(track["lrc_path"].isNull());
  FP_CHECK(temp.library.trackLrc(id).isNull());
  const Json rows = temp.library.getAllTracks("", "imported_at", "ASC");
  FP_CHECK_EQ(rows.size(), 1u);
  FP_CHECK_EQ(jsonString(rows.at(0)["file_path"]), std::string());

  // The row is still there: reading is null-safe, it is not deleted.
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
}

FP_TEST(stored_paths_write_outside_root_is_missing) {
  // The documented write behaviour: a caller that hands the Library an
  // absolute path outside the library root gets a "missing" row instead of an
  // absolute path silently stored (which would break on the next OS).
  PathLibrary temp("stored_write_outside");
  Json row = makeTrack("Outside", joinAll({temp.root, "../outside.mp3"}));
  bool inserted = false;
  FP_CHECK(temp.library.upsertTrack(row, &inserted));
  FP_CHECK(inserted);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
  const Json stored = rawRow(temp.library, 1);
  FP_CHECK_EQ(jsonString(stored["file_path"]), std::string());
  FP_CHECK_EQ(jsonString(temp.library.getTrack(1)["file_path"]), std::string());
}

// ── every row that leaves the class is converted ──────────────────────────

FP_TEST(stored_paths_other_readers_return_absolute) {
  PathLibrary temp("stored_readers");
  const std::string song = temp.absolute("Artist/Album/Song.mp3");
  const std::string cover = temp.absolute("Artist/Album/.covers/cover.jpg");
  const int64_t id = insertTrack(temp.library, "Song", song);
  FP_CHECK(temp.library.setTrackCover(id, Json::string(cover), Json::string("file")));

  // getPlaylistTracks: t.* rows.
  const int64_t playlist = temp.library.createPlaylist("List", Json());
  FP_CHECK(playlist > 0);
  FP_CHECK(temp.library.addToPlaylist(playlist, id));
  const Json playlistRows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(playlistRows.size(), 1u);
  FP_CHECK_EQ(jsonString(playlistRows.at(0)["file_path"]), song);
  FP_CHECK_EQ(jsonString(playlistRows.at(0)["cover_path"]), cover);

  // getPlayHistory: the denormalised track columns.
  const int64_t session = temp.library.playStart(id);
  FP_CHECK(session > 0);
  FP_CHECK(temp.library.playEnd(session, 10.0, 10.0));
  const Json history = temp.library.getPlayHistory(10);
  FP_CHECK_EQ(history.size(), 1u);
  FP_CHECK_EQ(jsonString(history.at(0)["file_path"]), song);
  FP_CHECK_EQ(jsonString(history.at(0)["cover_path"]), cover);

  // pendingLoudness / pendingLoudnessTrack: the analyzer opens file_path.
  const Json pending = temp.library.pendingLoudness(10);
  FP_CHECK_EQ(pending.size(), 1u);
  FP_CHECK_EQ(jsonString(pending.at(0)["file_path"]), song);
  FP_CHECK_EQ(jsonString(temp.library.pendingLoudnessTrack(id)["file_path"]), song);
}

// ── switchTracks runs the same migration ──────────────────────────────────

FP_TEST(stored_paths_switch_tracks_migrates_v1_library) {
  // The migration hook lives in openTracksLocked(), so switching from one
  // library to an existing v1 library must convert it too (not only a direct
  // openTracks() at startup).
  PathLibrary temp("stored_switch");
  const std::string secondDir = joinAll({temp.root, "second-library"});
  std::error_code ignored;
  fs::create_directories(secondDir, ignored);
  const std::string secondDb = joinAll({secondDir, "tracks.db"});
  createV1Database(secondDb);
  const std::string song = joinAll({secondDir, "Song.mp3"});
  const int64_t id = insertRawTrack(secondDb, "Song", song);

  std::string error;
  FP_CHECK(temp.library.switchTracks(secondDir, &error));
  FP_CHECK_EQ(fs::path(temp.library.tracksPath()).parent_path().string(), secondDir);
  FP_CHECK_EQ(fs::path(temp.library.tracksPath()).filename().string(),
              std::string("tracks.db"));
  FP_CHECK_EQ(rawUserVersion(temp.library), fp::schema::kVersion);
  FP_CHECK_EQ(rawColumn(temp.library, id, "file_path"), std::string("Song.mp3"));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["file_path"]), song);

  // Switching back re-derives the root of the original library; its (already
  // v2) rows are untouched.
  FP_CHECK(temp.library.switchTracks(temp.root, &error));
  FP_CHECK_EQ(rawUserVersion(temp.library), fp::schema::kVersion);
}

// ── newer schemas are still refused ───────────────────────────────────────

FP_TEST(stored_paths_refuses_newer_schema) {
  const std::string dir = fptest::tempDir("stored_newer");
  const std::string dbPath = joinAll({dir, "tracks.db"});
  {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(dbPath, &error));
    FP_CHECK(raw.exec(fp::schema::kTracksSql, &error));
    FP_CHECK(fp::schema::setUserVersion(raw, fp::schema::kVersion + 1, &error));
    raw.close();
  }
  // applyTracks' newer-schema refusal must still apply after the migration hook.
  fp::Library library;
  std::string error;
  FP_CHECK(!library.openTracks(dbPath, &error));
  FP_CHECK(!library.tracksOpen());
  fptest::removeDir(dir);
}
