// FreePlayer core — playlist CRUD, ordering and atomic replacement.
// Ports DatabaseTests.testCreatePlaylist/testDeletePlaylist/testRenamePlaylist/
// testAddTracksToPlaylistAppendsAfterTail plus the bridge reply contract
// (createPlaylist returns a bare rowid, not a boolean).

#include <filesystem>
#include <string>
#include <vector>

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
  /// Absolute path under the temp library root. tracks.db stores paths relative
  /// to this root (D6), so fixtures must stay inside it.
  std::string path(const std::string& name) const {
    return fptest::joinNative(dir, name);
  }
};

std::string baseName(const std::string& path) {
  const size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

int64_t insertTrack(fp::Library& library, const std::string& title,
                    const std::string& filePath) {
  Json row = Json::object();
  row.set("title", Json::string(title));
  row.set("duration", Json::real(100.0));
  row.set("file_path", Json::string(filePath));
  row.set("file_name", Json::string(baseName(filePath)));
  row.set("file_format", Json::string("mp3"));
  bool inserted = false;
  FP_CHECK(library.upsertTrack(row, &inserted));
  return library.trackIdByPath(filePath);
}

int64_t newPlaylist(fp::Library& library, const std::string& name) {
  const int64_t id = library.createPlaylist(name, Json());
  FP_CHECK(id > 0);
  return id;
}

std::vector<int64_t> positionsOf(const Json& rows) {
  std::vector<int64_t> positions;
  for (const Json& row : rows.elements()) positions.push_back(row["position"].asInt64());
  return positions;
}

std::vector<int64_t> idsOf(const Json& rows) {
  std::vector<int64_t> ids;
  for (const Json& row : rows.elements()) ids.push_back(row["id"].asInt64());
  return ids;
}

}  // namespace

FP_TEST(playlists_create_returns_bare_rowid_and_row_shape) {
  TempLibrary temp("pl_create");
  const int64_t id = temp.library.createPlaylist("My Playlist", Json::string("A test playlist"));
  // The bridge reply must be the new rowid, never the exec success flag
  // (Database.swift:835-860 / DatabaseTests.testCreatePlaylistBridgeRepliesWithBareNumber).
  FP_CHECK(id > 0);

  const Json playlists = temp.library.getPlaylists();
  FP_CHECK_EQ(playlists.size(), 1u);
  const Json row = playlists.at(0);
  FP_CHECK_EQ(row["id"].asInt64(), id);
  FP_CHECK_EQ(row["name"].asString(), std::string("My Playlist"));
  FP_CHECK_EQ(row["description"].asString(), std::string("A test playlist"));
  FP_CHECK(row["created_at"].isString());
  FP_CHECK(row["updated_at"].isString());
  // `SELECT *` keeps the schema order the renderer reads.
  const std::vector<std::string> keys = row.keys();
  FP_CHECK_EQ(keys.size(), 5u);
  FP_CHECK_EQ(keys[0], std::string("id"));
  FP_CHECK_EQ(keys[1], std::string("name"));
  FP_CHECK_EQ(keys[2], std::string("description"));
  FP_CHECK_EQ(keys[3], std::string("created_at"));
  FP_CHECK_EQ(keys[4], std::string("updated_at"));
}

FP_TEST(playlists_create_without_description_stores_null) {
  TempLibrary temp("pl_null_desc");
  const int64_t id = newPlaylist(temp.library, "No Description");
  FP_CHECK(id > 0);
  FP_CHECK(temp.library.getPlaylists().at(0)["description"].isNull());
}

FP_TEST(playlists_rename_and_delete) {
  TempLibrary temp("pl_rename");
  const int64_t id = newPlaylist(temp.library, "Old Name");
  FP_CHECK(temp.library.renamePlaylist(id, Json::string("New Name")));
  FP_CHECK_EQ(jsonString(temp.library.getPlaylists().at(0)["name"]),
              std::string("New Name"));
  // A missing name becomes "" rather than keeping the old one
  // (Database.swift:954-958).
  FP_CHECK(temp.library.renamePlaylist(id, Json()));
  FP_CHECK_EQ(jsonString(temp.library.getPlaylists().at(0)["name"]), std::string(""));

  FP_CHECK(temp.library.deletePlaylist(id));
  FP_CHECK_EQ(temp.library.getPlaylists().size(), 0u);
  FP_CHECK(temp.library.deletePlaylist(id));  // already gone, still true
}

FP_TEST(playlists_add_single_appends_and_ignores_duplicates) {
  TempLibrary temp("pl_add");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t b = insertTrack(temp.library, "B", temp.path("lib/b.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");

  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  FP_CHECK(temp.library.addToPlaylist(playlist, b));
  Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(rows.size(), 2u);
  FP_CHECK_EQ(positionsOf(rows), (std::vector<int64_t>{0, 1}));
  FP_CHECK_EQ(idsOf(rows), (std::vector<int64_t>{a, b}));

  // UNIQUE(playlist_id, track_id) + INSERT OR IGNORE makes a re-add a no-op.
  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(rows.size(), 2u);
  FP_CHECK_EQ(positionsOf(rows), (std::vector<int64_t>{0, 1}));
}

FP_TEST(playlists_add_batch_appends_after_current_tail) {
  TempLibrary temp("pl_batch");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t b = insertTrack(temp.library, "B", temp.path("lib/b.mp3"));
  const int64_t c = insertTrack(temp.library, "C", temp.path("lib/c.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");

  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  Json batch = Json::array();
  batch.push(Json::integer(b));
  batch.push(Json::integer(c));
  // Pre-fix the bridge hardcoded position 0, which collided with a's slot and
  // made ORDER BY position nondeterministic.
  FP_CHECK(temp.library.addTracksToPlaylist(playlist, batch));
  const Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(rows.size(), 3u);
  FP_CHECK_EQ(positionsOf(rows), (std::vector<int64_t>{0, 1, 2}));
  FP_CHECK_EQ(idsOf(rows), (std::vector<int64_t>{a, b, c}));
}

FP_TEST(playlists_batch_with_non_numeric_ids_reports_failure) {
  TempLibrary temp("pl_batch_bad");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  Json batch = Json::array();
  batch.push(Json::integer(a));
  batch.push(Json::string("not-an-id"));
  // The Swift helper skipped the entry, inserted the numeric one and reported
  // the batch as failed (Database.swift:887-915).
  FP_CHECK(!temp.library.addTracksToPlaylist(playlist, batch));
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 1u);
  FP_CHECK(!temp.library.addTracksToPlaylist(playlist, Json::string("not-an-array")));
}

FP_TEST(playlists_set_tracks_replaces_contents_in_order) {
  TempLibrary temp("pl_set");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t b = insertTrack(temp.library, "B", temp.path("lib/b.mp3"));
  const int64_t c = insertTrack(temp.library, "C", temp.path("lib/c.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");

  Json first = Json::array();
  first.push(Json::integer(a));
  first.push(Json::integer(b));
  FP_CHECK(temp.library.setPlaylistTracks(playlist, first));
  Json second = Json::array();
  second.push(Json::integer(b));
  second.push(Json::integer(c));
  FP_CHECK(temp.library.setPlaylistTracks(playlist, second));
  const Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(idsOf(rows), (std::vector<int64_t>{b, c}));
  FP_CHECK_EQ(positionsOf(rows), (std::vector<int64_t>{0, 1}));
}

FP_TEST(playlists_set_tracks_rolls_back_on_constraint_failure) {
  TempLibrary temp("pl_set_rollback");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t b = insertTrack(temp.library, "B", temp.path("lib/b.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  Json first = Json::array();
  first.push(Json::integer(a));
  first.push(Json::integer(b));
  FP_CHECK(temp.library.setPlaylistTracks(playlist, first));

  // A non-existent track id violates the FK; DELETE + INSERT must roll back as
  // one unit, leaving the old contents rather than an emptied playlist
  // (Database.swift:917-935).
  Json broken = Json::array();
  broken.push(Json::integer(a));
  broken.push(Json::integer(999999));
  FP_CHECK(!temp.library.setPlaylistTracks(playlist, broken));
  const Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(idsOf(rows), (std::vector<int64_t>{a, b}));
}

FP_TEST(playlists_set_tracks_empty_clears_the_list) {
  TempLibrary temp("pl_set_empty");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  Json empty = Json::array();
  FP_CHECK(temp.library.setPlaylistTracks(playlist, empty));
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 0u);
}

FP_TEST(playlists_remove_track_leaves_the_rest) {
  TempLibrary temp("pl_remove");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t b = insertTrack(temp.library, "B", temp.path("lib/b.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  FP_CHECK(temp.library.addToPlaylist(playlist, b));
  FP_CHECK(temp.library.removeFromPlaylist(playlist, a));
  const Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(rows.size(), 1u);
  FP_CHECK_EQ(rows.at(0)["id"].asInt64(), b);
}

FP_TEST(playlists_get_tracks_keeps_track_columns_then_position) {
  TempLibrary temp("pl_shape");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  const Json rows = temp.library.getPlaylistTracks(playlist);
  FP_CHECK_EQ(rows.size(), 1u);
  const std::vector<std::string> keys = rows.at(0).keys();
  // t.* first (so the renderer's track handling is unchanged), then the two
  // playlist-specific columns.
  FP_CHECK_EQ(keys.size(), 31u);
  FP_CHECK_EQ(keys[0], std::string("id"));
  FP_CHECK_EQ(keys[1], std::string("title"));
  FP_CHECK_EQ(keys[keys.size() - 2], std::string("position"));
  FP_CHECK_EQ(keys[keys.size() - 1], std::string("added_to_playlist_at"));
  FP_CHECK(rows.at(0)["added_to_playlist_at"].isString());
}

FP_TEST(playlists_add_to_missing_playlist_fails) {
  TempLibrary temp("pl_missing");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  // FK violation: the playlist row does not exist.
  FP_CHECK(!temp.library.addToPlaylist(123456, a));
  Json batch = Json::array();
  batch.push(Json::integer(a));
  FP_CHECK(!temp.library.addTracksToPlaylist(123456, batch));
}

FP_TEST(playlists_delete_cascades_mappings_but_keeps_tracks) {
  TempLibrary temp("pl_delete");
  const int64_t a = insertTrack(temp.library, "A", temp.path("lib/a.mp3"));
  const int64_t playlist = newPlaylist(temp.library, "List");
  FP_CHECK(temp.library.addToPlaylist(playlist, a));
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 1u);

  FP_CHECK(temp.library.deletePlaylist(playlist));
  FP_CHECK_EQ(temp.library.getPlaylistTracks(playlist).size(), 0u);
  // ON DELETE CASCADE removes playlist_tracks rows only; the track survives.
  FP_CHECK_EQ(temp.library.trackCount(), static_cast<int64_t>(1));
}

FP_TEST(playlists_closed_database_is_null_safe) {
  fp::Library library;
  FP_CHECK(library.getPlaylists().isArray());
  FP_CHECK_EQ(library.getPlaylists().size(), 0u);
  FP_CHECK_EQ(library.createPlaylist("x", Json()), static_cast<int64_t>(0));
  FP_CHECK(!library.addToPlaylist(1, 1));
  FP_CHECK(!library.renamePlaylist(1, Json::string("y")));
  FP_CHECK(!library.deletePlaylist(1));
  FP_CHECK(library.getPlaylistTracks(1).isArray());
  FP_CHECK_EQ(library.getPlaylistTracks(1).size(), 0u);
}
