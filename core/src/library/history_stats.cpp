// FreePlayer core — play history and stats (tracks DB).
//
// Port of Database.swift:800-831 (history), :1142-1220 (sessions + listening
// stats) and :1231-1356 (the Extended Stats plugin's whitelisted query
// surface). Every sort/order identifier comes from a fixed map inside this
// file; the renderer only ever supplies a view name, search text, a
// whitelisted sort key and page bounds, and only the search pattern and
// LIMIT/OFFSET are bound. That is the whole SQL-injection defence.

#include <algorithm>
#include <cmath>
#include <string>
#include <utility>
#include <vector>

#include "fp/library.hpp"

namespace fp {
namespace {

/// Little-endian ASCII lowercase, enough for "ASC"/"DESC"/"time"/"plays"
/// comparisons (Database.swift:1243 lowercased()).
std::string asciiLower(const std::string& text) {
  std::string out = text;
  for (char& c : out) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return out;
}

std::string trackOrder(const std::string& metric) {
  // Only two fixed orderings, never an interpolated caller string
  // (Database.swift:1176-1182).
  return metric == "time" ? "total_listen_time DESC, play_count DESC, t.title ASC"
                          : "play_count DESC, total_listen_time DESC, t.title ASC";
}

std::string artistOrder(const std::string& metric) {
  return metric == "time" ? "total_listen_time DESC, play_count DESC, t.artist ASC"
                          : "play_count DESC, total_listen_time DESC, t.artist ASC";
}

}  // namespace

// ── play sessions ───────────────────────────────────────────────────────────

int64_t Library::playStart(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (!tracks_.isOpen()) return 0;
  // Timestamp comes from SQLite, like the Swift INSERT, so the DB clock is the
  // only clock involved (Database.swift:1144-1156).
  if (!runSql(tracks_,
              "INSERT INTO play_history (track_id, started_at)"
              " VALUES (?, datetime('now'))",
              {Json::integer(trackId)})) {
    return 0;
  }
  const int64_t id = tracks_.lastInsertRowid();
  return id > 0 ? id : 0;
}

bool Library::playEnd(int64_t historyId, double durationSeconds,
                      double playPercentage) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const double trackDuration = queryDouble(
      tracks_,
      "SELECT t.duration AS d FROM play_history h"
      " JOIN tracks t ON t.id = h.track_id WHERE h.id = ?",
      {Json::integer(historyId)}, 0.0);
  // A session can legitimately outlast the file when the user seeks back and
  // keeps listening; the stored listening time must still be bounded by the
  // track's own length. Unknown duration (0) is left untouched
  // (Database.swift:1158-1173).
  double seconds = std::isfinite(durationSeconds) ? std::max(durationSeconds, 0.0) : 0.0;
  if (std::isfinite(trackDuration) && trackDuration > 0) {
    seconds = std::min(seconds, trackDuration);
  }
  const double percent = std::isfinite(playPercentage)
                             ? std::min(std::max(playPercentage, 0.0), 100.0)
                             : 0.0;
  return runSql(tracks_,
                "UPDATE play_history SET ended_at = datetime('now'),"
                " duration_seconds = ?, play_percentage = ? WHERE id = ?",
                {Json::real(seconds), Json::real(percent), Json::integer(historyId)});
}

Json Library::getPlayHistory(int64_t limit) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // The track columns are denormalised into the reply so the history view can
  // render titles without a second call (Database.swift:814-818). D6: the
  // selected path columns are stored relative, so convert them back to
  // absolute before they leave the class.
  return absolutizeTrackRows(queryAll(
      tracks_,
      "SELECT ph.*, t.title, t.artist, t.album, t.file_path, t.cover_path"
      " FROM play_history ph JOIN tracks t ON ph.track_id = t.id"
      " ORDER BY ph.started_at DESC LIMIT ?",
      {Json::integer(limit)}));
}

// ── listening stats ─────────────────────────────────────────────────────────

Json Library::getStats(const std::string& metric) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Anything other than "time" ranks by play count (Database.swift:1177).
  const std::string rank = metric == "time" ? "time" : "plays";
  Json stats = Json::object();
  stats.set("totalTracks", Json::integer(queryInt(
                                tracks_, "SELECT COUNT(*) AS c FROM tracks", {}, 0)));
  stats.set("totalDuration",
            Json::real(queryDouble(
                tracks_, "SELECT COALESCE(SUM(duration), 0) AS d FROM tracks", {},
                0.0)));
  stats.set("totalPlays", Json::integer(queryInt(
                              tracks_, "SELECT COUNT(*) AS c FROM play_history", {},
                              0)));
  const int64_t uniqueTracks = queryInt(
      tracks_, "SELECT COUNT(DISTINCT track_id) AS c FROM play_history", {}, 0);
  stats.set("uniqueTracks", Json::integer(uniqueTracks));
  stats.set("totalTime",
            Json::real(queryDouble(
                tracks_,
                "SELECT COALESCE(SUM(duration_seconds), 0) AS t FROM play_history",
                {}, 0.0)));
  // The renderer's Stats view dereferences this key; older builds returned only
  // the four counters and the page went black (Database.swift:1192-1197).
  stats.set("uniqueTracksPlayed", Json::integer(uniqueTracks));
  stats.set("topTracks",
            queryAll(tracks_,
                     "SELECT t.id, t.title, t.artist, COUNT(h.id) AS play_count,"
                     " COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time"
                     " FROM play_history h JOIN tracks t ON t.id = h.track_id"
                     " GROUP BY h.track_id ORDER BY " +
                         trackOrder(rank) + " LIMIT 20",
                     {}));
  stats.set("topArtists",
            queryAll(tracks_,
                     "SELECT t.artist, COUNT(h.id) AS play_count,"
                     " COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time"
                     " FROM play_history h JOIN tracks t ON t.id = h.track_id"
                     " GROUP BY t.artist ORDER BY " +
                         artistOrder(rank) + " LIMIT 20",
                     {}));
  // `started_at` is written by SQLite's datetime('now'), i.e. UTC text. Group by
  // the listener's local day: the renderer labels each bucket with that date, so
  // UTC buckets would file an evening listen (local time) under the previous day.
  stats.set("dailyStats",
            queryAll(tracks_,
                     "SELECT date(started_at, 'localtime') AS date,"
                     " COALESCE(SUM(duration_seconds), 0) AS total_time,"
                     " COUNT(*) AS plays"
                     " FROM play_history GROUP BY date(started_at, 'localtime')"
                     " ORDER BY date DESC LIMIT 30",
                     {}));
  return stats;
}

// ── Extended Stats plugin surface ───────────────────────────────────────────

Json Library::queryStats(const Json& params) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const std::string view = params.getString("view", "");
  // Bound the search input before it reaches LIKE: 200 code points, trimmed
  // (Database.swift:1238-1247).
  const std::string search =
      trimSearch(truncateSearch(params.getString("search", ""), 200));
  const int64_t limit =
      std::min(std::max(params.getInt64("limit", 50), static_cast<int64_t>(1)),
               static_cast<int64_t>(200));
  const int64_t offset =
      std::min(std::max(params.getInt64("offset", 0), static_cast<int64_t>(0)),
               static_cast<int64_t>(1000000));
  const std::string sortBy = params.getString("sortBy", "");
  const std::string sortDir =
      asciiLower(params.getString("sortDir", "desc")) == "asc" ? "ASC" : "DESC";
  const std::string metric = params.getString("metric", "") == "time" ? "time" : "plays";
  const std::string pattern = likePattern(search);
  const bool hasSearch = !search.empty();
  const std::vector<Json> likeArgs =
      hasSearch ? std::vector<Json>{Json::string(pattern), Json::string(pattern)}
                : std::vector<Json>{};

  const auto total = [&](const std::string& sql, const std::vector<Json>& args) {
    return queryInt(tracks_, sql, args, 0);
  };

  if (view == "top_tracks") {
    const std::string whereSql =
        hasSearch ? "WHERE (t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\')"
                  : "";
    const std::string order = trackOrder(metric);
    const int64_t totalRows =
        total("SELECT COUNT(DISTINCT h.track_id) AS c FROM play_history h"
              " JOIN tracks t ON t.id = h.track_id " +
                  whereSql,
              likeArgs);
    std::vector<Json> args = likeArgs;
    args.push_back(Json::integer(limit));
    args.push_back(Json::integer(offset));
    const Json rows = queryAll(
        tracks_,
        "SELECT t.id, t.title, t.artist, COUNT(h.id) AS play_count,"
        " COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time"
        " FROM play_history h JOIN tracks t ON t.id = h.track_id " +
            whereSql + " GROUP BY h.track_id ORDER BY " + order +
            " LIMIT ? OFFSET ?",
        args);
    return makePage(rows, totalRows, limit, offset);
  }

  if (view == "top_artists") {
    const std::string whereSql = hasSearch ? "WHERE t.artist LIKE ? ESCAPE '\\'" : "";
    const std::vector<Json> args =
        hasSearch ? std::vector<Json>{Json::string(pattern)} : std::vector<Json>{};
    const std::string order = artistOrder(metric);
    const int64_t totalRows =
        total("SELECT COUNT(DISTINCT t.artist) AS c FROM play_history h"
              " JOIN tracks t ON t.id = h.track_id " +
                  whereSql,
              args);
    std::vector<Json> rowArgs = args;
    rowArgs.push_back(Json::integer(limit));
    rowArgs.push_back(Json::integer(offset));
    const Json rows = queryAll(
        tracks_,
        "SELECT t.artist, COUNT(h.id) AS play_count,"
        " COALESCE(SUM(h.duration_seconds), 0) AS total_listen_time"
        " FROM play_history h JOIN tracks t ON t.id = h.track_id " +
            whereSql + " GROUP BY t.artist ORDER BY " + order +
            " LIMIT ? OFFSET ?",
        rowArgs);
    return makePage(rows, totalRows, limit, offset);
  }

  if (view == "history") {
    const std::vector<std::pair<std::string, std::string>> sortMap = {
        {"started_at", "h.started_at"},
        {"duration_seconds", "h.duration_seconds"},
        {"play_percentage", "h.play_percentage"},
        {"title", "t.title"},
        {"artist", "t.artist"},
    };
    std::string orderCol = "h.started_at";
    for (const auto& entry : sortMap) {
      if (entry.first == sortBy) orderCol = entry.second;
    }
    const std::string whereSql =
        hasSearch ? "WHERE (t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\')"
                  : "";
    const int64_t totalRows = total(
        "SELECT COUNT(*) AS c FROM play_history h"
        " JOIN tracks t ON t.id = h.track_id " +
            whereSql,
        likeArgs);
    std::vector<Json> args = likeArgs;
    args.push_back(Json::integer(limit));
    args.push_back(Json::integer(offset));
    const Json rows = queryAll(
        tracks_,
        "SELECT h.id, h.track_id, t.title, t.artist, h.started_at, h.ended_at,"
        " h.duration_seconds, h.play_percentage"
        " FROM play_history h JOIN tracks t ON t.id = h.track_id " +
            whereSql + " ORDER BY " + orderCol + " " + sortDir + ", h.id " +
            sortDir + " LIMIT ? OFFSET ?",
        args);
    return makePage(rows, totalRows, limit, offset);
  }

  if (view == "tracks") {
    const std::vector<std::pair<std::string, std::string>> sortMap = {
        {"title", "title"},     {"artist", "artist"}, {"album", "album"},
        {"year", "year"},       {"duration", "duration"},
        {"imported_at", "imported_at"},
    };
    std::string orderCol = "imported_at";
    for (const auto& entry : sortMap) {
      if (entry.first == sortBy) orderCol = entry.second;
    }
    const std::string whereSql =
        hasSearch ? "WHERE (title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\'"
                    " OR album LIKE ? ESCAPE '\\' OR genre LIKE ? ESCAPE '\\')"
                  : "";
    const std::vector<Json> args =
        hasSearch ? std::vector<Json>{Json::string(pattern), Json::string(pattern),
                                      Json::string(pattern), Json::string(pattern)}
                  : std::vector<Json>{};
    const int64_t totalRows =
        total("SELECT COUNT(*) AS c FROM tracks " + whereSql, args);
    std::vector<Json> rowArgs = args;
    rowArgs.push_back(Json::integer(limit));
    rowArgs.push_back(Json::integer(offset));
    const Json rows = queryAll(
        tracks_,
        "SELECT id, title, artist, album, genre, year, duration, file_format,"
        " bitrate, sample_rate, imported_at"
        " FROM tracks " +
            whereSql + " ORDER BY " + orderCol + " " + sortDir + ", id " +
            sortDir + " LIMIT ? OFFSET ?",
        rowArgs);
    return makePage(rows, totalRows, limit, offset);
  }

  if (view == "playlists") {
    const std::vector<std::pair<std::string, std::string>> sortMap = {
        {"name", "p.name"},
        {"created_at", "p.created_at"},
        {"updated_at", "p.updated_at"},
        {"track_count", "track_count"},
    };
    std::string orderCol = "p.updated_at";
    for (const auto& entry : sortMap) {
      if (entry.first == sortBy) orderCol = entry.second;
    }
    const std::string whereSql =
        hasSearch ? "WHERE (p.name LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\')"
                  : "";
    const int64_t totalRows = total(
        "SELECT COUNT(*) AS c FROM playlists p " + whereSql, likeArgs);
    std::vector<Json> args = likeArgs;
    args.push_back(Json::integer(limit));
    args.push_back(Json::integer(offset));
    const Json rows = queryAll(
        tracks_,
        "SELECT p.id, p.name, p.description, p.created_at, p.updated_at,"
        " (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id)"
        " AS track_count"
        " FROM playlists p " +
            whereSql + " ORDER BY " + orderCol + " " + sortDir + ", p.id " +
            sortDir + " LIMIT ? OFFSET ?",
        args);
    return makePage(rows, totalRows, limit, offset);
  }

  // Unknown/malicious view names are never interpolated: empty page
  // (Database.swift:1353-1354).
  return makePage(Json::array(), 0, limit, offset);
}

}  // namespace fp
