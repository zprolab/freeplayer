// FreePlayer core — play history, listening stats and the Extended Stats
// query surface. Ports DatabaseTests.testPlayStartAndEnd /
// testEndPlaySessionClampsDurationToTrackLength /
// testListeningStatsRanksByPlaysOrTime /
// testQueryStatsPagesSearchesAndEscapesWildcards.

#include <cmath>
#include <limits>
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

Json makeTrack(const std::string& title, const std::string& filePath,
               double duration) {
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

int64_t insertTrack(fp::Library& library, const std::string& title,
                    const std::string& filePath, double duration) {
  bool inserted = false;
  FP_CHECK(library.upsertTrack(makeTrack(title, filePath, duration), &inserted));
  return library.trackIdByPath(filePath);
}

void setArtist(fp::Library& library, int64_t id, const std::string& artist) {
  Json payload = Json::object();
  payload.set("id", Json::integer(id));
  payload.set("artist", Json::string(artist));
  FP_CHECK(library.updateTrack(payload));
}

Json query(fp::Library& library, const Json& params) {
  return library.queryStats(params);
}

Json statsParams(const std::string& view) {
  Json params = Json::object();
  params.set("view", Json::string(view));
  return params;
}

}  // namespace

// ── play sessions ───────────────────────────────────────────────────────────

FP_TEST(history_play_start_returns_session_and_joined_row) {
  TempLibrary temp("hist_start");
  const int64_t id = insertTrack(temp.library, "Play Test", temp.path("tmp/play.mp3"), 100.0);
  const int64_t session = temp.library.playStart(id);
  FP_CHECK(session > 0);

  const Json history = temp.library.getPlayHistory(10);
  FP_CHECK_EQ(history.size(), 1u);
  const Json row = history.at(0);
  FP_CHECK_EQ(row["id"].asInt64(), session);
  FP_CHECK_EQ(row["track_id"].asInt64(), id);
  FP_CHECK(row["started_at"].isString());
  FP_CHECK(row["ended_at"].isNull());
  // The track columns are denormalised so the history view renders without a
  // second call (Database.swift:814-818).
  FP_CHECK_EQ(row["title"].asString(), std::string("Play Test"));
  FP_CHECK_EQ(row["artist"].asString(), std::string("Artist"));
  FP_CHECK_EQ(row["album"].asString(), std::string("Album"));
  FP_CHECK_EQ(row["file_path"].asString(), std::string(temp.path("tmp/play.mp3")));
  FP_CHECK(row["cover_path"].isNull());
}

FP_TEST(history_play_end_clamps_duration_to_track_length) {
  TempLibrary temp("hist_clamp");
  const int64_t id = insertTrack(temp.library, "Clamp", temp.path("tmp/clamp.mp3"), 100.0);
  const int64_t session = temp.library.playStart(id);
  FP_CHECK(session > 0);
  // 500 seconds cannot be listening time for a 100-second file.
  FP_CHECK(temp.library.playEnd(session, 500.0, 120.0));
  const Json row = temp.library.getPlayHistory(10).at(0);
  FP_CHECK_EQ(row["duration_seconds"].asDouble(), 100.0);
  FP_CHECK_EQ(row["play_percentage"].asDouble(), 100.0);
  FP_CHECK(row["ended_at"].isString());
}

FP_TEST(history_play_end_leaves_unknown_duration_unclamped) {
  TempLibrary temp("hist_unknown");
  const int64_t id = insertTrack(temp.library, "Zero", temp.path("tmp/zero.mp3"), 0.0);
  const int64_t session = temp.library.playStart(id);
  FP_CHECK(temp.library.playEnd(session, 42.0, 50.0));
  const Json row = temp.library.getPlayHistory(10).at(0);
  // Unknown duration (0) must not clamp a real listening time to zero.
  FP_CHECK_EQ(row["duration_seconds"].asDouble(), 42.0);
  FP_CHECK_EQ(row["play_percentage"].asDouble(), 50.0);
}

FP_TEST(history_play_end_sanitizes_non_finite_and_negative_inputs) {
  TempLibrary temp("hist_finite");
  const int64_t id = insertTrack(temp.library, "Edge", temp.path("tmp/edge.mp3"), 100.0);
  const double nan = std::numeric_limits<double>::quiet_NaN();
  const int64_t first = temp.library.playStart(id);
  FP_CHECK(temp.library.playEnd(first, nan, -5.0));

  const int64_t second = temp.library.playStart(id);
  FP_CHECK(temp.library.playEnd(second, -3.0, 150.0));

  // Both sessions share started_at (SQLite second resolution), so look the row
  // up by id instead of relying on the tie order of ORDER BY started_at.
  const Json history = temp.library.getPlayHistory(10);
  const Json* firstRow = nullptr;
  const Json* secondRow = nullptr;
  for (const Json& row : history.elements()) {
    if (row["id"].asInt64() == first) firstRow = &row;
    if (row["id"].asInt64() == second) secondRow = &row;
  }
  FP_CHECK(firstRow != nullptr);
  FP_CHECK(secondRow != nullptr);
  FP_CHECK_EQ((*firstRow)["duration_seconds"].asDouble(), 0.0);
  FP_CHECK_EQ((*firstRow)["play_percentage"].asDouble(), 0.0);
  FP_CHECK_EQ((*secondRow)["duration_seconds"].asDouble(), 0.0);
  FP_CHECK_EQ((*secondRow)["play_percentage"].asDouble(), 100.0);
}

FP_TEST(history_play_start_missing_track_returns_zero) {
  TempLibrary temp("hist_missing");
  // FK violation on track_id: the insert fails and the bridge gets 0.
  FP_CHECK_EQ(temp.library.playStart(999999), static_cast<int64_t>(0));
  FP_CHECK_EQ(temp.library.getPlayHistory(10).size(), 0u);
}

FP_TEST(history_limit_is_honoured) {
  TempLibrary temp("hist_limit");
  const int64_t id = insertTrack(temp.library, "Repeat", temp.path("tmp/repeat.mp3"), 60.0);
  for (int i = 0; i < 3; ++i) {
    const int64_t session = temp.library.playStart(id);
    FP_CHECK(session > 0);
    FP_CHECK(temp.library.playEnd(session, 30.0, 50.0));
  }
  FP_CHECK_EQ(temp.library.getPlayHistory(2).size(), 2u);
  FP_CHECK_EQ(temp.library.getPlayHistory(10).size(), 3u);
}

// ── getStats ────────────────────────────────────────────────────────────────

FP_TEST(stats_empty_library_has_the_full_renderer_shape) {
  TempLibrary temp("stats_empty");
  const Json stats = temp.library.getStats("plays");
  // The Stats view dereferences these keys; an older build returned only four
  // counters and the page went black (Database.swift:1192-1197).
  const std::vector<std::string> keys = stats.keys();
  const std::vector<std::string> expected = {
      "totalTracks",   "totalDuration",      "totalPlays", "uniqueTracks",
      "totalTime",     "uniqueTracksPlayed", "topTracks",  "topArtists",
      "dailyStats"};
  FP_CHECK_EQ(keys.size(), expected.size());
  for (size_t i = 0; i < expected.size(); ++i) FP_CHECK_EQ(keys[i], expected[i]);
  FP_CHECK_EQ(stats["totalTracks"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(stats["totalDuration"].asDouble(), 0.0);
  FP_CHECK_EQ(stats["totalPlays"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK(stats["topTracks"].isArray());
  FP_CHECK_EQ(stats["topTracks"].size(), 0u);
  FP_CHECK(stats["topArtists"].isArray());
  FP_CHECK(stats["dailyStats"].isArray());
}

FP_TEST(stats_ranks_by_plays_or_by_time) {
  TempLibrary temp("stats_rank");
  const int64_t longId = insertTrack(temp.library, "Long", temp.path("tmp/long.mp3"), 300.0);
  const int64_t shortId = insertTrack(temp.library, "Short", temp.path("tmp/short.mp3"), 60.0);
  setArtist(temp.library, longId, "Long Artist");
  setArtist(temp.library, shortId, "Short Artist");

  // One long listen (300s) vs three short ones (3 x 60s = 180s).
  const int64_t longSession = temp.library.playStart(longId);
  FP_CHECK(temp.library.playEnd(longSession, 300.0, 100.0));
  for (int i = 0; i < 3; ++i) {
    const int64_t session = temp.library.playStart(shortId);
    FP_CHECK(temp.library.playEnd(session, 60.0, 100.0));
  }

  const Json byPlays = temp.library.getStats("plays");
  const Json byTime = temp.library.getStats("time");
  FP_CHECK_EQ(byPlays["topTracks"].at(0)["title"].asString(), std::string("Short"));
  FP_CHECK_EQ(byTime["topTracks"].at(0)["title"].asString(), std::string("Long"));
  FP_CHECK_EQ(byPlays["topArtists"].at(0)["artist"].asString(),
              std::string("Short Artist"));
  FP_CHECK_EQ(byTime["topArtists"].at(0)["artist"].asString(),
              std::string("Long Artist"));

  // Counters and daily aggregation.
  FP_CHECK_EQ(byPlays["totalTracks"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(byPlays["totalDuration"].asDouble(), 360.0);
  FP_CHECK_EQ(byPlays["totalPlays"].asInt64(), static_cast<int64_t>(4));
  FP_CHECK_EQ(byPlays["uniqueTracks"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(byPlays["uniqueTracksPlayed"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(byPlays["totalTime"].asDouble(), 480.0);
  FP_CHECK_EQ(byPlays["dailyStats"].size(), 1u);
  FP_CHECK_EQ(byPlays["dailyStats"].at(0)["plays"].asInt64(),
              static_cast<int64_t>(4));
  FP_CHECK_EQ(byPlays["dailyStats"].at(0)["total_time"].asDouble(), 480.0);
  // Anything other than "time" ranks by plays, like the Swift comparison.
  FP_CHECK_EQ(jsonString(temp.library.getStats("bogus")["topTracks"].at(0)["title"]),
              std::string("Short"));
}

// ── queryStats ──────────────────────────────────────────────────────────────

FP_TEST(query_stats_top_tracks_pages_and_searches) {
  TempLibrary temp("qs_top");
  const int64_t alpha = insertTrack(temp.library, "Alpha", temp.path("tmp/alpha.mp3"), 100.0);
  const int64_t beta = insertTrack(temp.library, "Beta", temp.path("tmp/beta.mp3"), 200.0);
  for (int i = 0; i < 2; ++i) {
    const int64_t session = temp.library.playStart(alpha);
    FP_CHECK(temp.library.playEnd(session, 100.0, 100.0));
  }
  const int64_t betaSession = temp.library.playStart(beta);
  FP_CHECK(temp.library.playEnd(betaSession, 200.0, 100.0));

  Json params = statsParams("top_tracks");
  params.set("metric", Json::string("plays"));
  params.set("limit", Json::integer(1));
  params.set("offset", Json::integer(0));
  Json page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(page["limit"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(page["offset"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(page["rows"].size(), 1u);
  FP_CHECK_EQ(page["rows"].at(0)["title"].asString(), std::string("Alpha"));

  params.set("offset", Json::integer(1));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["rows"].at(0)["title"].asString(), std::string("Beta"));

  // Search joins the filter and only matches the searched track.
  Json history = statsParams("history");
  history.set("search", Json::string("Beta"));
  history.set("limit", Json::integer(50));
  page = query(temp.library, history);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(page["rows"].at(0)["title"].asString(), std::string("Beta"));
}

FP_TEST(query_stats_escapes_like_wildcards) {
  TempLibrary temp("qs_escape");
  insertTrack(temp.library, "Alpha", temp.path("tmp/alpha.mp3"), 100.0);
  insertTrack(temp.library, "Beta", temp.path("tmp/beta.mp3"), 200.0);
  Json params = statsParams("tracks");
  params.set("search", Json::string("%"));
  params.set("limit", Json::integer(50));
  // LIKE wildcards in user input are literals, not "match everything"
  // (Database.swift:1222-1229).
  Json page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(0));

  params.set("search", Json::string("Alpha"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(page["rows"].size(), 1u);
}

FP_TEST(query_stats_tracks_view_sorts_and_clamps_page_bounds) {
  TempLibrary temp("qs_tracks");
  for (int i = 0; i < 5; ++i) {
    Json row = makeTrack("T" + std::to_string(i),
                         temp.path("tmp/t") + std::to_string(i) + ".mp3",
                         static_cast<double>(i + 1));
    row.set("genre", Json::string(i == 2 ? "Jazz" : "Rock"));
    bool inserted = false;
    FP_CHECK(temp.library.upsertTrack(row, &inserted));
  }
  Json params = statsParams("tracks");
  params.set("limit", Json::integer(1000));   // clamped to 200
  params.set("offset", Json::integer(-10));   // clamped to 0
  Json page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(5));
  FP_CHECK_EQ(page["limit"].asInt64(), static_cast<int64_t>(200));
  FP_CHECK_EQ(page["offset"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(page["rows"].size(), 5u);

  // A per-view sort key is honoured; the unknown fallback is imported_at.
  params.set("sortBy", Json::string("duration"));
  params.set("sortDir", Json::string("desc"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["rows"].at(0)["duration"].asDouble(), 5.0);
  params.set("sortBy", Json::string("genre; DROP TABLE tracks --"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(5));

  // Search covers title/artist/album/genre.
  params.set("search", Json::string("Jazz"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(1));
}

FP_TEST(query_stats_history_view_sorts_and_filters) {
  TempLibrary temp("qs_history");
  const int64_t alpha = insertTrack(temp.library, "Alpha", temp.path("tmp/alpha.mp3"), 100.0);
  const int64_t beta = insertTrack(temp.library, "Beta", temp.path("tmp/beta.mp3"), 50.0);
  const int64_t a1 = temp.library.playStart(alpha);
  FP_CHECK(temp.library.playEnd(a1, 80.0, 80.0));
  const int64_t b1 = temp.library.playStart(beta);
  FP_CHECK(temp.library.playEnd(b1, 10.0, 20.0));

  Json params = statsParams("history");
  params.set("sortBy", Json::string("duration_seconds"));
  params.set("sortDir", Json::string("asc"));
  params.set("limit", Json::integer(50));
  Json page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(page["rows"].at(0)["title"].asString(), std::string("Beta"));
  // The reply shape the plugin renders.
  const std::vector<std::string> keys = page["rows"].at(0).keys();
  FP_CHECK_EQ(keys.size(), 8u);
  FP_CHECK_EQ(keys[0], std::string("id"));
  FP_CHECK_EQ(keys[1], std::string("track_id"));
  FP_CHECK(keys[2] == "title" || keys[2] == "artist");

  params.set("search", Json::string("Alpha"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(1));
}

FP_TEST(query_stats_playlists_view_reports_track_count) {
  TempLibrary temp("qs_playlists");
  const int64_t a = insertTrack(temp.library, "A", temp.path("tmp/a.mp3"), 10.0);
  const int64_t b = insertTrack(temp.library, "B", temp.path("tmp/b.mp3"), 10.0);
  const int64_t first = temp.library.createPlaylist("First", Json::string("one"));
  const int64_t second = temp.library.createPlaylist("Second", Json::string("two"));
  FP_CHECK(temp.library.addToPlaylist(first, a));
  FP_CHECK(temp.library.addToPlaylist(first, b));

  Json params = statsParams("playlists");
  params.set("sortBy", Json::string("track_count"));
  params.set("sortDir", Json::string("desc"));
  Json page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(page["rows"].at(0)["id"].asInt64(), first);
  FP_CHECK_EQ(page["rows"].at(0)["track_count"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(page["rows"].at(1)["id"].asInt64(), second);
  FP_CHECK_EQ(page["rows"].at(1)["track_count"].asInt64(), static_cast<int64_t>(0));

  params.set("search", Json::string("Two"));
  page = query(temp.library, params);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(1));
}

FP_TEST(query_stats_unknown_view_returns_empty_page) {
  TempLibrary temp("qs_unknown");
  insertTrack(temp.library, "A", temp.path("tmp/a.mp3"), 10.0);
  Json params = statsParams("../tracks");
  params.set("limit", Json::integer(25));
  params.set("offset", Json::integer(5));
  const Json page = query(temp.library, params);
  // Never interpolated: an unknown view is an empty page, not an error.
  FP_CHECK(page["rows"].isArray());
  FP_CHECK_EQ(page["rows"].size(), 0u);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(page["limit"].asInt64(), static_cast<int64_t>(25));
  FP_CHECK_EQ(page["offset"].asInt64(), static_cast<int64_t>(5));
}

FP_TEST(query_stats_closed_database_is_null_safe) {
  fp::Library library;
  Json params = statsParams("top_tracks");
  const Json page = library.queryStats(params);
  FP_CHECK(page["rows"].isArray());
  FP_CHECK_EQ(page["rows"].size(), 0u);
  FP_CHECK_EQ(page["total"].asInt64(), static_cast<int64_t>(0));
}
