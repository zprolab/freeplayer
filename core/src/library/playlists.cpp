// FreePlayer core — playlists (tracks DB).
//
// Port of Database.swift:833-958. The important invariants:
//   * createPlaylist returns the new rowid (the bridge replies with it), never
//     a boolean;
//   * positions are append-only queues: MAX(position)+1 for both single and
//     batch appends, so ORDER BY position is deterministic;
//   * the UNIQUE(playlist_id, track_id) constraint makes re-adding a track a
//     no-op (INSERT OR IGNORE), while setPlaylistTracks re-inserts with a plain
//     INSERT so a duplicate id in the replacement list is reported as failure.

#include <algorithm>
#include <string>
#include <vector>

#include "fp/library.hpp"

namespace fp {

int64_t Library::createPlaylist(const std::string& name, const Json& description) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // A missing description binds NULL, which is what the Swift bridge passed for
  // an absent `description` key (Database.swift:841-860).
  return runInsert(tracks_,
                   "INSERT INTO playlists (name, description) VALUES (?, ?)",
                   {Json::string(name), description});
}

Json Library::getPlaylists() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // `SELECT *` keeps every playlists column in schema order; the renderer reads
  // name/description/created_at/updated_at directly (Database.swift:862-864).
  return queryAll(tracks_, "SELECT * FROM playlists ORDER BY updated_at DESC", {});
}

bool Library::renamePlaylist(int64_t playlistId, const Json& name) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // The bridge passes `d["name"] as? String`; a missing/typed-wrong name became
  // "" rather than leaving the old name (Database.swift:954-958).
  const std::string text = name.isString() ? name.asString() : std::string();
  return runSql(tracks_,
                "UPDATE playlists SET name = ?, updated_at = CURRENT_TIMESTAMP"
                " WHERE id = ?",
                {Json::string(text), Json::integer(playlistId)});
}

bool Library::deletePlaylist(int64_t playlistId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // playlist_tracks rows go away through ON DELETE CASCADE.
  return runSql(tracks_, "DELETE FROM playlists WHERE id = ?",
                {Json::integer(playlistId)});
}

bool Library::addToPlaylist(int64_t playlistId, int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Next free tail position; -1 + 1 = 0 on an empty playlist
  // (Database.swift:866-872).
  const int64_t position = queryInt(
      tracks_,
      "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks"
      " WHERE playlist_id = ?",
      {Json::integer(playlistId)}, 0);
  // OR IGNORE: the UNIQUE(playlist_id, track_id) constraint turns a duplicate
  // add into a no-op instead of moving the track or failing the call.
  return runSql(tracks_,
                "INSERT OR IGNORE INTO playlist_tracks"
                " (playlist_id, track_id, position) VALUES (?, ?, ?)",
                {Json::integer(playlistId), Json::integer(trackId),
                 Json::integer(position)});
}

bool Library::addTracksToPlaylist(int64_t playlistId, const Json& trackIds) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (!trackIds.isArray()) return false;
  // Append AFTER the current tail. The old bridge hardcoded startAt 0, which
  // duplicated positions on non-empty playlists (Database.swift:874-885).
  const int64_t start = queryInt(
      tracks_,
      "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks"
      " WHERE playlist_id = ?",
      {Json::integer(playlistId)}, 0);
  return insertPlaylistTracks(tracks_, playlistId, trackIds, start, true);
}

bool Library::setPlaylistTracks(int64_t playlistId, const Json& trackIds) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (!trackIds.isArray()) return false;
  // DELETE + every INSERT must be one unit: the old two-step left the playlist
  // emptied when an insert failed halfway (Database.swift:917-935).
  Transaction tx(*this, Transaction::Domain::Tracks);
  std::string error;
  if (!tx.begin(&error)) return false;
  if (!runSql(tracks_, "DELETE FROM playlist_tracks WHERE playlist_id = ?",
              {Json::integer(playlistId)}, &error)) {
    tx.rollback();
    return false;
  }
  if (!insertPlaylistTracks(tracks_, playlistId, trackIds, 0, false)) {
    tx.rollback();
    return false;
  }
  if (!tx.commit(&error)) return false;
  return true;
}

bool Library::removeFromPlaylist(int64_t playlistId, int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return runSql(tracks_,
                "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
                {Json::integer(playlistId), Json::integer(trackId)});
}

Json Library::getPlaylistTracks(int64_t playlistId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // t.* first so every tracks column keeps its name/order, then the two
  // playlist-specific columns (Database.swift:937-941). D6: the selected
  // file_path/cover_path/lrc_path are stored relative and must leave this
  // class absolute, like every other SELECT * row.
  return absolutizeTrackRows(queryAll(
      tracks_,
      "SELECT t.*, pt.position, pt.added_at as added_to_playlist_at"
      " FROM playlist_tracks pt JOIN tracks t ON pt.track_id = t.id"
      " WHERE pt.playlist_id = ? ORDER BY pt.position",
      {Json::integer(playlistId)}));
}

bool Library::insertPlaylistTracks(Db& db, int64_t playlistId,
                                   const Json& trackIds, int64_t startAt,
                                   bool orIgnore) {
  // Shared helper for addTracksToPlaylist/setPlaylistTracks
  // (Database.swift:887-915). The caller holds the lock.
  if (!db.isOpen() || !trackIds.isArray()) return false;
  const std::string sql =
      orIgnore ? "INSERT OR IGNORE INTO playlist_tracks"
                 " (playlist_id, track_id, position) VALUES (?, ?, ?)"
               : "INSERT INTO playlist_tracks"
                 " (playlist_id, track_id, position) VALUES (?, ?, ?)";
  std::string error;
  auto stmt = db.prepare(sql, &error);
  if (!stmt) return false;

  bool allOk = true;
  int64_t position = startAt;
  for (const Json& entry : trackIds.elements()) {
    // The Swift guard skipped non-NSNumber entries and flagged the batch as
    // failed while still inserting the numeric ones.
    if (!entry.isNumber()) {
      allOk = false;
      continue;
    }
    stmt->bind(1, playlistId);
    stmt->bind(2, entry.asInt64());
    stmt->bind(3, position);
    ++position;
    if (!stmt->run(&error)) allOk = false;
    stmt->reset();
  }
  // Bump the playlist so `ORDER BY updated_at DESC` reflects the edit. The
  // Swift helper was `return allOk && runTracksExec(...)`, i.e. a failed batch
  // skipped the timestamp update entirely (short-circuit), so mirror that.
  if (!allOk) return false;
  return runSql(db,
                "UPDATE playlists SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                {Json::integer(playlistId)}, &error);
}

}  // namespace fp
