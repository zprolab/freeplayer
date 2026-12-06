// FreePlayer core — tracks table (tracks DB).
//
// Port of Database.swift:596-718 (queries + CRUD) and :1025-1079 (LRC / cover /
// metadata provenance). The renderer reads `SELECT * FROM tracks` rows
// directly, so every query here must keep the schema's column names/order and
// SQLite's own value typing.

#include <cmath>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "fp/library.hpp"

namespace fp {
namespace {

std::string joinWith(const std::vector<std::string>& parts, const char* separator) {
  std::string out;
  for (size_t i = 0; i < parts.size(); ++i) {
    if (i != 0) out += separator;
    out += parts[i];
  }
  return out;
}

/// Sort columns getTracks may order by (Database.swift:599). Anything else
/// falls back to imported_at instead of being interpolated into SQL.
bool isSortableTrackColumn(const std::string& name) {
  static const std::set<std::string> kAllowed = {"title",     "artist",
                                                 "album",     "duration",
                                                 "imported_at", "year"};
  return kAllowed.count(name) != 0;
}

/// Columns updateTrack may write. The keys arrive over the renderer bridge, so
/// they are untrusted input that used to be interpolated straight into the
/// UPDATE statement; mirrors UPDATE_WHITELIST in src/plugins/api.js
/// (Database.swift:678-688).
bool isUpdatableTrackColumn(const std::string& name) {
  static const std::set<std::string> kAllowed = {
      "title", "artist", "album", "genre", "year",
      "track_number", "disc_number", "meta_source",
  };
  return kAllowed.count(name) != 0;
}

}  // namespace

// ── reads ───────────────────────────────────────────────────────────────────

Json Library::getAllTracks(const std::string& search, const std::string& sortBy,
                           const std::string& sortDir) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const std::string column =
      isSortableTrackColumn(sortBy) ? sortBy : std::string("imported_at");
  // Database.swift:601: only the exact string "ASC" is ascending; anything
  // else (including the bridge default "DESC") is descending.
  const std::string direction = sortDir == "ASC" ? "ASC" : "DESC";

  std::string sql = "SELECT * FROM tracks";
  std::vector<Json> params;
  if (!search.empty()) {
    // NOTE: this path deliberately does NOT escape LIKE wildcards, matching
    // Database.swift:604-608. Only queryStats() escapes (Database.swift:1222).
    // Preserving the difference keeps getTracks behaviour identical.
    sql += " WHERE title LIKE ? OR artist LIKE ? OR album LIKE ?";
    const Json term = Json::string("%" + search + "%");
    params = {term, term, term};
  }
  sql += " ORDER BY " + column + " " + direction;
  // D6: raw rows are library-relative; the renderer consumes absolute paths.
  return absolutizeTrackRows(queryAll(tracks_, sql, params));
}

Json Library::getTrack(int64_t id) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  Json row = queryOne(tracks_, "SELECT * FROM tracks WHERE id = ?",
                      {Json::integer(id)});
  absolutizeTrackRow(row);
  return row;
}

int64_t Library::trackIdByPath(const std::string& path) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // The caller passes an absolute path; the row stores the relative form.
  if (path.empty()) return 0;
  const std::string stored =
      paths::toStoredRelative(libraryRoot_, path, pathStyle_);
  if (stored.empty()) return 0;
  return queryInt(tracks_, "SELECT id FROM tracks WHERE file_path = ?",
                  {Json::string(stored)}, 0);
}

int64_t Library::trackCount() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return queryInt(tracks_, "SELECT COUNT(*) AS c FROM tracks", {}, 0);
}

double Library::totalDuration() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return queryDouble(tracks_, "SELECT COALESCE(SUM(duration), 0) AS d FROM tracks",
                     {}, 0.0);
}

int64_t Library::countTracksWithCover(const std::string& coverPath) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Same translation as trackIdByPath: the API speaks absolute paths.
  if (coverPath.empty()) return 0;
  const std::string stored =
      paths::toStoredRelative(libraryRoot_, coverPath, pathStyle_);
  if (stored.empty()) return 0;
  return queryInt(tracks_, "SELECT COUNT(*) AS c FROM tracks WHERE cover_path = ?",
                  {Json::string(stored)}, 0);
}

// ── writes ──────────────────────────────────────────────────────────────────

bool Library::upsertTrack(const Json& row, bool* inserted) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (inserted != nullptr) *inserted = false;
  if (!tracks_.isOpen()) return false;

  // Defaults come from the Swift dictionary fallbacks (Database.swift:659-667).
  // fieldOr() intentionally keeps an explicit JSON null as NULL instead of
  // taking the default, which is what `dictionary[key] ?? default` did — a
  // caller passing NSNull gets a NOT NULL constraint failure, not a silent
  // default.
  //
  // D6: the import pipeline works in absolute paths, the row stores them
  // relative. The conflict lookup below must use the stored form, otherwise a
  // re-import of the same file would insert a duplicate.
  const Json filePath = storedFilePath(fieldOr(row, "file_path", Json::string("")));
  const int64_t existing =
      queryInt(tracks_, "SELECT id FROM tracks WHERE file_path = ?", {filePath}, 0);

  // SQL is a byte-for-byte port of Database.swift:620-658. The CASE arms are
  // the load-bearing part:
  //   * meta_source='user' keeps hand-typed descriptive fields on re-import;
  //   * COALESCE keeps an online cover when the file has no artwork;
  //   * loudness survives only when the bytes (file_size) did not change.
  const std::string sql =
      "INSERT INTO tracks (title, artist, album, track_number, disc_number, genre, year,"
      " duration, file_path, file_name, file_size, file_format, bitrate, sample_rate,"
      " channels, cover_path, replaygain_gain, replaygain_peak, meta_source, cover_source)"
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      " ON CONFLICT(file_path) DO UPDATE SET"
      " title = CASE WHEN tracks.meta_source = 'user' THEN tracks.title ELSE excluded.title END,"
      " artist = CASE WHEN tracks.meta_source = 'user' THEN tracks.artist ELSE excluded.artist END,"
      " album = CASE WHEN tracks.meta_source = 'user' THEN tracks.album ELSE excluded.album END,"
      " track_number = CASE WHEN tracks.meta_source = 'user' THEN tracks.track_number ELSE excluded.track_number END,"
      " disc_number = CASE WHEN tracks.meta_source = 'user' THEN tracks.disc_number ELSE excluded.disc_number END,"
      " genre = CASE WHEN tracks.meta_source = 'user' THEN tracks.genre ELSE excluded.genre END,"
      " year = CASE WHEN tracks.meta_source = 'user' THEN tracks.year ELSE excluded.year END,"
      " duration = excluded.duration,"
      " file_name = excluded.file_name, file_size = excluded.file_size,"
      " file_format = excluded.file_format, bitrate = excluded.bitrate,"
      " sample_rate = excluded.sample_rate, channels = excluded.channels,"
      " cover_path = COALESCE(excluded.cover_path, tracks.cover_path),"
      " cover_source = COALESCE(excluded.cover_source, tracks.cover_source),"
      " meta_source = CASE WHEN tracks.meta_source = 'user' THEN 'user' ELSE excluded.meta_source END,"
      " replaygain_gain = excluded.replaygain_gain, replaygain_peak = excluded.replaygain_peak,"
      " loudness_lufs = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_lufs ELSE NULL END,"
      " loudness_peak = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_peak ELSE NULL END,"
      " loudness_failed = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_failed ELSE 0 END,"
      " loudness_measured_at = CASE WHEN tracks.file_size = excluded.file_size THEN tracks.loudness_measured_at ELSE NULL END,"
      " updated_at = CURRENT_TIMESTAMP";

  const std::vector<Json> params = {
      fieldOr(row, "title", Json::string("")),
      fieldOr(row, "artist", Json::string("Unknown Artist")),
      fieldOr(row, "album", Json::string("Unknown Album")),
      fieldOr(row, "track_number", Json()),
      fieldOr(row, "disc_number", Json()),
      fieldOr(row, "genre", Json()),
      fieldOr(row, "year", Json()),
      fieldOr(row, "duration", Json::integer(0)),
      filePath,
      fieldOr(row, "file_name", Json::string("")),
      fieldOr(row, "file_size", Json::integer(0)),
      fieldOr(row, "file_format", Json()),
      fieldOr(row, "bitrate", Json()),
      fieldOr(row, "sample_rate", Json()),
      fieldOr(row, "channels", Json()),
      // D6: nullable media paths are stored relative, null when they do not
      // live inside the library (the boundary never stores an absolute path).
      storedOptionalPath(fieldOr(row, "cover_path", Json())),
      fieldOr(row, "replaygain_gain", Json::integer(0)),
      fieldOr(row, "replaygain_peak", Json::integer(0)),
      fieldOr(row, "meta_source", Json()),
      fieldOr(row, "cover_source", Json()),
  };
  if (!runSql(tracks_, sql, params)) return false;
  if (inserted != nullptr) *inserted = existing == 0;
  return true;
}

bool Library::updateTrack(const Json& payload, bool bypassUserProtection) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // No path column is in UPDATE_WHITELIST (isUpdatableTrackColumn), so this is
  // not a D6 conversion boundary: a renderer edit can never write file_path,
  // cover_path or lrc_path (the cover/lrc helpers below own those columns). If
  // the whitelist ever grows a path column, convert it with storedFilePath()/
  // storedOptionalPath() here.
  // P1-11: a plugin/provider write must not replace descriptive fields the
  // user edited by hand. The import UPSERT already protects meta_source='user';
  // this is the same rule for updateTrack. Only that row's owner can change it:
  // an explicit meta_source='user' is a user edit and is always allowed.
  bool existingUserMetadata = false;
  const bool explicitUserEdit =
      payload.has("meta_source") && payload["meta_source"].asString() == "user";
  if (!explicitUserEdit) {
    const Json existing = queryAll(
        tracks_, "SELECT meta_source FROM tracks WHERE id = ?",
        {Json::integer(payload.getInt64("id", 0))}, {});
    existingUserMetadata =
        existing.size() > 0 && existing.at(0).getString("meta_source") == "user";
  }
  static const std::set<std::string> kUserOwned = {
      "title", "artist", "album", "genre", "year",
      "track_number", "disc_number", "meta_source",
  };
  std::vector<std::string> sets;
  std::vector<Json> values;
  for (const auto& member : payload.members()) {
    if (!isUpdatableTrackColumn(member.first)) continue;
    if (!bypassUserProtection && existingUserMetadata &&
        kUserOwned.count(member.first) != 0) {
      continue;
    }
    sets.push_back(member.first + " = ?");
    values.push_back(member.second);
  }
  // The renderer may send a payload that only contains `id` (or nothing the UI
  // is allowed to edit); that is not an error worth running SQL for.
  if (sets.empty()) return false;
  sets.push_back("updated_at = CURRENT_TIMESTAMP");
  values.push_back(Json::integer(payload.getInt64("id", 0)));
  const std::string sql =
      "UPDATE tracks SET " + joinWith(sets, ", ") + " WHERE id = ?";
  return runSql(tracks_, sql, values);
}

bool Library::deleteTrack(int64_t id) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Foreign keys are ON (Db::open), so playlist_tracks and play_history rows
  // are removed by the schema's ON DELETE CASCADE.
  return runSql(tracks_, "DELETE FROM tracks WHERE id = ?", {Json::integer(id)});
}

// ── media / provenance helpers ──────────────────────────────────────────────

bool Library::setTrackCover(int64_t trackId, const Json& coverPath,
                            const Json& source) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Database.swift:1031-1049: a source only has meaning while a value exists.
  // The Swift comment also warns about binding an Optional; Json keeps the
  // three cases (NULL / value / source) explicit.
  // D6: the API takes an absolute path, the column stores the relative form.
  const Json storedCover = storedOptionalPath(coverPath);
  const Json sourceValue =
      (!storedCover.isNull() && source.isString()) ? source : Json();
  return runSql(tracks_,
                "UPDATE tracks SET cover_path = ?, cover_source = ?,"
                " updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                {storedCover, sourceValue, Json::integer(trackId)});
}

bool Library::setTrackLrc(int64_t trackId, const Json& lrcPath,
                          const Json& source) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Same provenance contract as setTrackCover; setTrackLrc does not touch
  // updated_at (Database.swift:1038). D6: absolute in, relative stored.
  const Json storedLrc = storedOptionalPath(lrcPath);
  const Json sourceValue =
      (!storedLrc.isNull() && source.isString()) ? source : Json();
  return runSql(tracks_, "UPDATE tracks SET lrc_path = ?, lyrics_source = ? WHERE id = ?",
                {storedLrc, sourceValue, Json::integer(trackId)});
}

Json Library::trackLrc(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const Json rows = queryAll(tracks_, "SELECT lrc_path FROM tracks WHERE id = ?",
                             {Json::integer(trackId)});
  if (!rows.isArray() || rows.size() == 0) return Json();
  // D6: the column is relative; callers (lrc.cpp, the bridge) need absolute.
  return absoluteOptionalPath(rows.at(0)["lrc_path"]);
}

Json Library::trackLyricsSource(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const Json rows = queryAll(tracks_,
                             "SELECT lyrics_source FROM tracks WHERE id = ?",
                             {Json::integer(trackId)});
  if (!rows.isArray() || rows.size() == 0) return Json();
  return rows.at(0)["lyrics_source"];
}

bool Library::setTrackMetaSource(int64_t trackId, const Json& source) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return runSql(tracks_, "UPDATE tracks SET meta_source = ? WHERE id = ?",
                {source, Json::integer(trackId)});
}

bool Library::clearTrackLrc(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return runSql(tracks_,
                "UPDATE tracks SET lrc_path = NULL, lyrics_source = NULL WHERE id = ?",
                {Json::integer(trackId)});
}

}  // namespace fp
