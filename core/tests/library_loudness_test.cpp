// FreePlayer core — dynamic-volume bookkeeping on the tracks table.
// Ports DatabaseTests.testLoudnessMeasurementRoundTripAndStatus,
// testFailedMeasurementIsSkippedUntilExplicitRetry,
// testPendingLoudnessIsCappedAndOrdered, testPendingLoudnessTrackOnlyReturnsEligibleRows
// and testInvalidMeasurementIsRejected.

#include <cmath>
#include <limits>
#include <filesystem>
#include <string>
#include <vector>

#include "fp/library.hpp"
#include "test_util.hpp"

using fp::Json;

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

void insertTrack(fp::Library& library, const std::string& title,
                 const std::string& filePath) {
  Json row = Json::object();
  row.set("title", Json::string(title));
  row.set("duration", Json::real(100.0));
  row.set("file_path", Json::string(filePath));
  row.set("file_name", Json::string(baseName(filePath)));
  row.set("file_format", Json::string("mp3"));
  bool inserted = false;
  FP_CHECK(library.upsertTrack(row, &inserted));
}

}  // namespace

FP_TEST(loudness_status_tracks_coverage_and_round_trips_measurements) {
  TempLibrary temp("loud_status");
  insertTrack(temp.library, "One", temp.path("tmp/one.mp3"));
  insertTrack(temp.library, "Two", temp.path("tmp/two.mp3"));
  const int64_t firstId = temp.library.trackIdByPath(temp.path("tmp/one.mp3"));

  Json status = temp.library.loudnessStatus();
  FP_CHECK_EQ(status["total"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(status["measured"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(status["pending"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(status["failed"].asInt64(), static_cast<int64_t>(0));

  // Fractional values are the regression Database.swift:76-98 fixed: a
  // -17.84 LUFS / 0.93 peak measurement must not be truncated to -17 / 0.
  FP_CHECK(temp.library.updateLoudness(firstId, -17.84, 0.93));
  const Json track = temp.library.getTrack(firstId);
  FP_CHECK_EQ(track["loudness_lufs"].asDouble(), -17.84);
  FP_CHECK_EQ(track["loudness_peak"].asDouble(), 0.93);
  FP_CHECK_EQ(track["loudness_failed"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK(track["loudness_measured_at"].isString());

  status = temp.library.loudnessStatus();
  FP_CHECK_EQ(status["measured"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(status["pending"].asInt64(), static_cast<int64_t>(1));
  // `SELECT *` rows carry the columns, so the renderer receives them.
  const Json listed = temp.library.getAllTracks("", "imported_at", "DESC");
  bool found = false;
  for (const Json& row : listed.elements()) {
    if (row["title"].asString() == "One") {
      found = row["loudness_lufs"].asDouble() == -17.84;
    }
  }
  FP_CHECK(found);
}

FP_TEST(loudness_failed_measurements_are_skipped_until_explicit_retry) {
  TempLibrary temp("loud_failed");
  insertTrack(temp.library, "Broken", temp.path("tmp/broken.ogg"));
  const int64_t id = temp.library.trackIdByPath(temp.path("tmp/broken.ogg"));

  FP_CHECK(temp.library.markLoudnessFailed(id));
  FP_CHECK_EQ(temp.library.loudnessStatus()["pending"].asInt64(),
              static_cast<int64_t>(0));
  // The counter is what keeps the Settings page from claiming "all measured"
  // while some files could not be decoded.
  FP_CHECK_EQ(temp.library.loudnessStatus()["failed"].asInt64(),
              static_cast<int64_t>(1));
  FP_CHECK_EQ(temp.library.pendingLoudness(10).size(), 0u);
  FP_CHECK_EQ(temp.library.pendingLoudness(10, true).size(), 1u);
  FP_CHECK_EQ(temp.library.loudnessStatus()["failed"].asInt64(),
              static_cast<int64_t>(0));

  // A successful measurement also clears a stale failure flag.
  FP_CHECK(temp.library.markLoudnessFailed(id));
  FP_CHECK(temp.library.updateLoudness(id, -20.0, 0.5));
  FP_CHECK_EQ(temp.library.getTrack(id)["loudness_failed"].asInt64(),
              static_cast<int64_t>(0));
}

FP_TEST(loudness_pending_is_capped_ordered_and_oldest_first) {
  TempLibrary temp("loud_pending");
  for (int i = 0; i < 12; ++i) {
    insertTrack(temp.library, "T" + std::to_string(i),
                temp.path("tmp/t") + std::to_string(i) + ".mp3");
  }
  FP_CHECK_EQ(temp.library.pendingLoudness(3).size(), 3u);
  // The cap is a defensive upper bound, not just the caller's number
  // (Database.swift:752).
  FP_CHECK(temp.library.pendingLoudness(500).size() <= 50u);
  FP_CHECK_EQ(temp.library.pendingLoudness(0).size(), 1u);

  const Json rows = temp.library.pendingLoudness(10);
  int64_t previous = 0;
  for (const Json& row : rows.elements()) {
    const int64_t id = row["id"].asInt64();
    FP_CHECK(id > previous);
    previous = id;
    FP_CHECK(row["file_path"].isString());
  }
}

FP_TEST(loudness_priority_track_only_returns_eligible_rows) {
  TempLibrary temp("loud_priority");
  insertTrack(temp.library, "Pending", temp.path("tmp/pending.mp3"));
  insertTrack(temp.library, "Measured", temp.path("tmp/measured.mp3"));
  insertTrack(temp.library, "Failed", temp.path("tmp/failed.mp3"));
  const int64_t pendingId = temp.library.trackIdByPath(temp.path("tmp/pending.mp3"));
  const int64_t measuredId = temp.library.trackIdByPath(temp.path("tmp/measured.mp3"));
  const int64_t failedId = temp.library.trackIdByPath(temp.path("tmp/failed.mp3"));
  FP_CHECK(temp.library.updateLoudness(measuredId, -18.0, 0.6));
  FP_CHECK(temp.library.markLoudnessFailed(failedId));

  // The renderer passes the track it just started so the sweep measures it
  // first; only a row that is actually pending may be selected.
  FP_CHECK_EQ(temp.library.pendingLoudnessTrack(pendingId)["id"].asInt64(),
              pendingId);
  FP_CHECK(temp.library.pendingLoudnessTrack(measuredId).isNull());
  FP_CHECK(temp.library.pendingLoudnessTrack(failedId).isNull());
  FP_CHECK(temp.library.pendingLoudnessTrack(0).isNull());
  FP_CHECK(temp.library.pendingLoudnessTrack(-5).isNull());
}

FP_TEST(loudness_rejects_non_finite_or_invalid_measurements) {
  TempLibrary temp("loud_invalid");
  insertTrack(temp.library, "One", temp.path("tmp/one.mp3"));
  const int64_t id = temp.library.trackIdByPath(temp.path("tmp/one.mp3"));
  const double nan = std::numeric_limits<double>::quiet_NaN();
  const double inf = std::numeric_limits<double>::infinity();
  FP_CHECK(!temp.library.updateLoudness(id, nan, 0.5));
  FP_CHECK(!temp.library.updateLoudness(id, -18.0, inf));
  FP_CHECK(!temp.library.updateLoudness(0, -18.0, 0.5));
  FP_CHECK(!temp.library.updateLoudness(-5, -18.0, 0.5));
  FP_CHECK(!temp.library.markLoudnessFailed(0));
  FP_CHECK(!temp.library.markLoudnessFailed(-1));
  FP_CHECK(temp.library.getTrack(id)["loudness_lufs"].isNull());
}
