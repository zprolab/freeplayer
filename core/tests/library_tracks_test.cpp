// FreePlayer core — tracks table semantics: SELECT * shape, import upsert,
// renderer update whitelist, search/sort, delete cascade and the LRC/cover/
// provenance helpers. Ports shell/Tests/UnitTests/DatabaseTests.swift
// (testReimportKeepsUserEdits, testUpdateTrackIgnoresNonWhitelisted..., ...).

#include <filesystem>
#include <string>
#include <vector>

#include "fp/db.hpp"
#include "fp/library.hpp"
#include "test_util.hpp"

using fp::Json;

/// Json::asString() returns a reference INTO the value; binding it from a
/// temporary (e.g. temp.library.getTrack(id)["x"]) dangles once the temporary
/// dies. Copy the string out before comparing.
static std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

namespace {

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

int64_t insertRow(fp::Library& library, const Json& row) {
  bool inserted = false;
  FP_CHECK(library.upsertTrack(row, &inserted));
  return library.trackIdByPath(row.getString("file_path"));
}

int64_t trackId(fp::Library& library, const std::string& filePath) {
  return library.trackIdByPath(filePath);
}

}  // namespace

// ── SELECT * contract ───────────────────────────────────────────────────────

FP_TEST(tracks_select_star_keeps_schema_column_order) {
  // The renderer consumes these rows directly, so names AND order are API.
  // Ported from schema/000_tracks.sql (Database.swift:262-301).
  const std::vector<std::string> expected = {
      "id",           "title",         "artist",        "album",
      "track_number", "disc_number",   "genre",         "year",
      "duration",     "file_path",     "file_name",     "file_size",
      "file_format",  "bitrate",       "sample_rate",   "channels",
      "cover_path",   "replaygain_gain", "replaygain_peak",
      "loudness_lufs", "loudness_peak", "loudness_failed", "loudness_measured_at",
      "meta_source",  "cover_source",  "lyrics_source", "imported_at",
      "updated_at",   "lrc_path"};

  TempLibrary temp("tracks_shape");
  insertTrack(temp.library, "Song", temp.path("lib/song.mp3"));

  fp::Db raw;
  std::string error;
  FP_CHECK(raw.open(temp.library.tracksPath(), &error));
  auto stmt = raw.prepare("PRAGMA table_info(tracks)", &error);
  FP_CHECK(stmt != nullptr);
  std::vector<std::string> actual;
  while (stmt->step(&error)) actual.push_back(stmt->columnText(1));
  FP_CHECK_EQ(actual.size(), expected.size());
  for (size_t i = 0; i < expected.size(); ++i) FP_CHECK_EQ(actual[i], expected[i]);
  raw.close();

  const Json rows = temp.library.getAllTracks("", "imported_at", "ASC");
  FP_CHECK_EQ(rows.size(), 1u);
  const std::vector<std::string> keys = rows.at(0).keys();
  FP_CHECK_EQ(keys.size(), expected.size());
  for (size_t i = 0; i < expected.size(); ++i) FP_CHECK_EQ(keys[i], expected[i]);
}

FP_TEST(tracks_row_preserves_integer_and_real_typing) {
  TempLibrary temp("tracks_types");
  Json row = makeTrack("Typed", temp.path("lib/typed.flac"), 123.456);
  row.set("year", Json::integer(1999));
  row.set("track_number", Json::integer(3));
  row.set("genre", Json());
  row.set("file_size", Json::integer(4096));
  row.set("replaygain_gain", Json::real(-3.25));
  const int64_t id = insertRow(temp.library, row);

  const Json track = temp.library.getTrack(id);
  // TEXT stays a string; INTEGER columns stay integers (rowids/JS must not see
  // 1.0); REAL columns stay real, including fractional values, which is the
  // regression Database.swift:76-98 fixed in the bind layer.
  FP_CHECK(track["title"].isString());
  FP_CHECK(track["year"].isInteger());
  FP_CHECK_EQ(track["year"].asInt64(), static_cast<int64_t>(1999));
  FP_CHECK(track["file_size"].isInteger());
  FP_CHECK(track["duration"].isNumber());
  FP_CHECK(!track["duration"].isInteger());
  FP_CHECK_EQ(track["duration"].asDouble(), 123.456);
  FP_CHECK(!track["replaygain_gain"].isInteger());
  FP_CHECK_EQ(track["replaygain_gain"].asDouble(), -3.25);
  FP_CHECK(track["genre"].isNull());
  FP_CHECK(track["id"].isInteger());
  FP_CHECK_EQ(track["id"].asInt64(), id);
  FP_CHECK(track["imported_at"].isString());
}

// ── import upsert ──────────────────────────────────────────────────────────

FP_TEST(tracks_upsert_reports_inserted_and_updates_on_conflict) {
  TempLibrary temp("tracks_upsert");
  bool inserted = false;
  FP_CHECK(temp.library.upsertTrack(makeTrack("First", temp.path("lib/a.mp3")), &inserted));
  FP_CHECK(inserted);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));

  // Same file_path: one row, the metadata is updated, and `inserted` is false.
  FP_CHECK(temp.library.upsertTrack(makeTrack("Second", temp.path("lib/a.mp3")), &inserted));
  FP_CHECK(!inserted);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
  FP_CHECK_EQ(jsonString(temp.library.getAllTracks("", "title", "ASC").at(0)["title"]),
              std::string("Second"));
}

FP_TEST(tracks_upsert_keeps_user_edited_metadata_on_reimport) {
  TempLibrary temp("tracks_user_edit");
  insertTrack(temp.library, "Mine", temp.path("lib/mine.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/mine.mp3"));

  // A manual edit owns the descriptive fields and stamps provenance
  // (DatabaseTests.testReimportKeepsUserEdits).
  Json edit = Json::object();
  edit.set("id", Json::integer(id));
  edit.set("title", Json::string("My Own Title"));
  edit.set("artist", Json::string("My Artist"));
  edit.set("meta_source", Json::string("user"));
  FP_CHECK(temp.library.updateTrack(edit));

  // A later scan of the same file carries the file's own tags.
  Json rescan = makeTrack("File Title", temp.path("lib/mine.mp3"), 222.0);
  rescan.set("artist", Json::string("File Artist"));
  rescan.set("album", Json::string("File Album"));
  rescan.set("bitrate", Json::integer(320));
  rescan.set("meta_source", Json::string("file"));
  FP_CHECK(temp.library.upsertTrack(rescan));

  const Json track = temp.library.getTrack(id);
  FP_CHECK_EQ(track["title"].asString(), std::string("My Own Title"));
  FP_CHECK_EQ(track["artist"].asString(), std::string("My Artist"));
  FP_CHECK_EQ(track["meta_source"].asString(), std::string("user"));
  // Technical facts still follow the file.
  FP_CHECK_EQ(track["duration"].asDouble(), 222.0);
  FP_CHECK_EQ(track["bitrate"].asInt64(), static_cast<int64_t>(320));
}

FP_TEST(tracks_upsert_explicit_null_values_survive_as_null) {
  TempLibrary temp("tracks_null");
  // Database.swift's `dictionary[key] ?? default` keeps an explicit NSNull, so
  // the column is written as NULL instead of falling back to the default.
  Json row = makeTrack("Nulls", temp.path("lib/nulls.mp3"));
  row.set("artist", Json());
  row.set("album", Json());
  row.set("year", Json());
  const int64_t id = insertRow(temp.library, row);
  const Json track = temp.library.getTrack(id);
  FP_CHECK(track["artist"].isNull());
  FP_CHECK(track["album"].isNull());
  FP_CHECK(track["year"].isNull());
}

FP_TEST(tracks_upsert_keeps_online_cover_unless_the_file_has_one) {
  TempLibrary temp("tracks_cover");
  insertTrack(temp.library, "Song", temp.path("lib/song.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/song.mp3"));
  FP_CHECK(temp.library.setTrackCover(id, Json::string(temp.path("lib/.covers/cover-1.jpg")),
                                      Json::string("plugin")));
  FP_CHECK_EQ(temp.library.countTracksWithCover(temp.path("lib/.covers/cover-1.jpg")),
              static_cast<int64_t>(1));

  // Re-import of a file without artwork: the file has nothing to say, so the
  // online cover survives (pre-fix it was NULLed).
  Json noCover = makeTrack("Song", temp.path("lib/song.mp3"));
  noCover.set("meta_source", Json::string("file"));
  FP_CHECK(temp.library.upsertTrack(noCover));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_path"]),
              std::string(temp.path("lib/.covers/cover-1.jpg")));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_source"]),
              std::string("plugin"));

  // Re-import of a file that embeds artwork: the file wins.
  Json withCover = makeTrack("Song", temp.path("lib/song.mp3"));
  withCover.set("cover_path", Json::string(temp.path("lib/.covers/cover.jpg")));
  withCover.set("cover_source", Json::string("file"));
  FP_CHECK(temp.library.upsertTrack(withCover));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_path"]),
              std::string(temp.path("lib/.covers/cover.jpg")));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_source"]),
              std::string("file"));
}

FP_TEST(tracks_upsert_drops_loudness_only_when_file_bytes_change) {
  TempLibrary temp("tracks_loudness_reimport");
  Json row = makeTrack("One", temp.path("tmp/one.mp3"));
  row.set("file_size", Json::integer(1000));
  const int64_t id = insertRow(temp.library, row);
  FP_CHECK(temp.library.updateLoudness(id, -18.0, 0.7));

  // Same path and size: a re-import must not throw the measurement away.
  Json same = makeTrack("One", temp.path("tmp/one.mp3"));
  same.set("file_size", Json::integer(1000));
  FP_CHECK(temp.library.upsertTrack(same));
  FP_CHECK_EQ(temp.library.getTrack(id)["loudness_lufs"].asDouble(), -18.0);

  // Different bytes: the old measurement is no longer valid.
  Json changed = makeTrack("One", temp.path("tmp/one.mp3"));
  changed.set("file_size", Json::integer(2000));
  FP_CHECK(temp.library.upsertTrack(changed));
  FP_CHECK(temp.library.getTrack(id)["loudness_lufs"].isNull());
  FP_CHECK_EQ(temp.library.pendingLoudness(10).size(), 1u);
}

// ── search / sort ──────────────────────────────────────────────────────────

FP_TEST(tracks_search_matches_title_artist_and_album) {
  TempLibrary temp("tracks_search");
  insertTrack(temp.library, "Hello World", temp.path("lib/1.mp3"));
  insertTrack(temp.library, "Goodbye World", temp.path("lib/2.mp3"));
  Json third = makeTrack("Hello Again", temp.path("lib/3.mp3"));
  third.set("artist", Json::string("Other Artist"));
  insertRow(temp.library, third);

  FP_CHECK_EQ(temp.library.getAllTracks("Hello", "title", "ASC").size(), 2u);
  FP_CHECK_EQ(temp.library.getAllTracks("Goodbye", "title", "ASC").size(), 1u);
  // artist/album are searched too (Database.swift:604-608).
  FP_CHECK_EQ(temp.library.getAllTracks("Other Artist", "title", "ASC").size(), 1u);
  FP_CHECK_EQ(temp.library.getAllTracks("Album", "title", "ASC").size(), 3u);
  FP_CHECK_EQ(temp.library.getAllTracks("no-such-text", "title", "ASC").size(), 0u);
}

FP_TEST(tracks_search_wildcards_are_not_escaped_matching_swift) {
  TempLibrary temp("tracks_search_like");
  insertTrack(temp.library, "Alpha", temp.path("lib/a.mp3"));
  insertTrack(temp.library, "Beta", temp.path("lib/b.mp3"));
  // getTracks does NOT escape LIKE wildcards in the Swift shell
  // (Database.swift:604-608); only queryStats does. Preserve that difference so
  // a search for "%" still means "everything" here.
  FP_CHECK_EQ(temp.library.getAllTracks("%", "title", "ASC").size(), 2u);
}

FP_TEST(tracks_sort_whitelist_and_direction) {
  TempLibrary temp("tracks_sort");
  insertTrack(temp.library, "Zebra", temp.path("lib/1.mp3"));
  insertTrack(temp.library, "Apple", temp.path("lib/2.mp3"));
  insertTrack(temp.library, "Mango", temp.path("lib/3.mp3"));

  const Json ascending = temp.library.getAllTracks("", "title", "ASC");
  FP_CHECK_EQ(ascending.at(0)["title"].asString(), std::string("Apple"));
  FP_CHECK_EQ(ascending.at(2)["title"].asString(), std::string("Zebra"));

  const Json descending = temp.library.getAllTracks("", "title", "DESC");
  FP_CHECK_EQ(descending.at(0)["title"].asString(), std::string("Zebra"));
  FP_CHECK_EQ(descending.at(2)["title"].asString(), std::string("Apple"));

  // Only the exact string "ASC" is ascending; lowercase "asc" is DESC, like the
  // Swift comparison (Database.swift:601).
  const Json lowercase = temp.library.getAllTracks("", "title", "asc");
  FP_CHECK_EQ(lowercase.at(0)["title"].asString(), std::string("Zebra"));
}

FP_TEST(tracks_sort_rejects_unknown_column_instead_of_injecting) {
  TempLibrary temp("tracks_sort_inject");
  insertTrack(temp.library, "One", temp.path("lib/1.mp3"));
  insertTrack(temp.library, "Two", temp.path("lib/2.mp3"));
  // An unknown/injected sort column must fall back to imported_at; the query
  // still has to succeed and the table must still exist.
  const Json rows =
      temp.library.getAllTracks("", "title; DROP TABLE tracks --", "ASC");
  FP_CHECK_EQ(rows.size(), 2u);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(2));
  // The whitelisted columns all work.
  for (const char* column : {"title", "artist", "album", "duration",
                             "imported_at", "year"}) {
    FP_CHECK_EQ(temp.library.getAllTracks("", column, "ASC").size(), 2u);
  }
}

// ── update / delete ────────────────────────────────────────────────────────

FP_TEST(tracks_update_ignores_non_whitelisted_and_injected_keys) {
  TempLibrary temp("tracks_update_guard");
  insertTrack(temp.library, "Original", temp.path("lib/original.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/original.mp3"));

  Json payload = Json::object();
  payload.set("id", Json::integer(id));
  payload.set("title", Json::string("Renamed"));
  payload.set("file_path", Json::string(temp.path("lib/evil.mp3")));
  payload.set("title = (SELECT file_path FROM tracks)", Json::string("x"));
  FP_CHECK(temp.library.updateTrack(payload));

  const Json track = temp.library.getTrack(id);
  FP_CHECK_EQ(track["title"].asString(), std::string("Renamed"));
  FP_CHECK_EQ(track["file_path"].asString(), std::string(temp.path("lib/original.mp3")));

  // Nothing writable in the payload -> false, no statement runs.
  Json onlyId = Json::object();
  onlyId.set("id", Json::integer(id));
  FP_CHECK(!temp.library.updateTrack(onlyId));
  Json blocked = Json::object();
  blocked.set("id", Json::integer(id));
  blocked.set("file_path", Json::string(temp.path("lib/evil.mp3")));
  FP_CHECK(!temp.library.updateTrack(blocked));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["file_path"]),
              std::string(temp.path("lib/original.mp3")));
}

FP_TEST(tracks_update_from_plugin_does_not_overwrite_user_edits) {
  TempLibrary temp("tracks_update_user_guard");
  insertTrack(temp.library, "Mine", temp.path("lib/mine.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/mine.mp3"));

  Json edit = Json::object();
  edit.set("id", Json::integer(id));
  edit.set("title", Json::string("My Own Title"));
  edit.set("meta_source", Json::string("user"));
  FP_CHECK(temp.library.updateTrack(edit));

  // A provider refresh (no meta_source='user') must be a no-op for user-owned
  // fields, including meta_source itself.
  Json plugin = Json::object();
  plugin.set("id", Json::integer(id));
  plugin.set("title", Json::string("Provider Title"));
  plugin.set("artist", Json::string("Provider Artist"));
  plugin.set("meta_source", Json::string("plugin"));
  FP_CHECK(!temp.library.updateTrack(plugin));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["title"]),
              std::string("My Own Title"));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["meta_source"]),
              std::string("user"));

  // The user can still edit their own row (explicit meta_source='user').
  Json userEdit = Json::object();
  userEdit.set("id", Json::integer(id));
  userEdit.set("title", Json::string("Renamed Again"));
  userEdit.set("meta_source", Json::string("user"));
  FP_CHECK(temp.library.updateTrack(userEdit));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["title"]),
              std::string("Renamed Again"));
}

FP_TEST(tracks_delete_cascades_to_playlists_and_history) {
  TempLibrary temp("tracks_delete");
  insertTrack(temp.library, "Delete Me", temp.path("lib/delete.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/delete.mp3"));
  const int64_t playlist = temp.library.createPlaylist("List", Json());
  FP_CHECK(temp.library.addToPlaylist(playlist, id));
  FP_CHECK(temp.library.playStart(id) > 0);
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 1u);

  FP_CHECK(temp.library.deleteTrack(id));
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(0));
  // FK ON DELETE CASCADE removes the playlist row and the history row.
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 0u);
  FP_CHECK_EQ(temp.library.getPlayHistory(10).size(), 0u);
  // The playlist itself is untouched.
  FP_CHECK_EQ(temp.library.getPlaylists().size(), 1u);
}

FP_TEST(tracks_count_and_total_duration) {
  TempLibrary temp("tracks_count");
  insertTrack(temp.library, "A", temp.path("lib/1.mp3"), 120.0);
  insertTrack(temp.library, "B", temp.path("lib/2.mp3"), 180.0);
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(2));
  FP_CHECK_EQ(temp.library.totalDuration(), 300.0);
  FP_CHECK(temp.library.trackIdByPath(temp.path("lib/missing.mp3")) == 0);
}

// ── media / provenance helpers ─────────────────────────────────────────────

FP_TEST(tracks_lrc_and_cover_provenance) {
  TempLibrary temp("tracks_provenance");
  insertTrack(temp.library, "Song", temp.path("lib/song.mp3"));
  const int64_t id = trackId(temp.library, temp.path("lib/song.mp3"));

  // DatabaseTests.testTrackSourcesAreRecordedAndCleared.
  FP_CHECK(temp.library.setTrackLrc(id, Json::string(temp.path("lib/song.1.lrc")),
                                    Json::string("plugin")));
  FP_CHECK_EQ(jsonString(temp.library.trackLrc(id)), std::string(temp.path("lib/song.1.lrc")));
  FP_CHECK_EQ(jsonString(temp.library.trackLyricsSource(id)),
              std::string("plugin"));
  FP_CHECK(temp.library.setTrackCover(id, Json::string(temp.path("lib/cover.jpg")),
                                      Json::string("file")));
  FP_CHECK_EQ(temp.library.countTracksWithCover(temp.path("lib/cover.jpg")),
              static_cast<int64_t>(1));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["cover_source"]),
              std::string("file"));

  // Clearing the value clears its provenance too.
  FP_CHECK(temp.library.setTrackLrc(id, Json()));
  FP_CHECK(temp.library.trackLrc(id).isNull());
  FP_CHECK(temp.library.trackLyricsSource(id).isNull());
  FP_CHECK(temp.library.setTrackCover(id, Json()));
  FP_CHECK(temp.library.getTrack(id)["cover_source"].isNull());

  FP_CHECK(temp.library.setTrackLrc(id, Json::string(temp.path("lib/a.lrc")),
                                    Json::string("file")));
  FP_CHECK(temp.library.clearTrackLrc(id));
  FP_CHECK(temp.library.trackLrc(id).isNull());
  FP_CHECK(temp.library.trackLyricsSource(id).isNull());

  FP_CHECK(temp.library.setTrackMetaSource(id, Json::string("plugin")));
  FP_CHECK_EQ(jsonString(temp.library.getTrack(id)["meta_source"]),
              std::string("plugin"));
  FP_CHECK(temp.library.setTrackMetaSource(id, Json()));
  FP_CHECK(temp.library.getTrack(id)["meta_source"].isNull());
}
