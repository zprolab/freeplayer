// FreePlayer core — loudness bookkeeping (tracks DB).
//
// Port of Database.swift:720-798. `loudness_lufs` NULL means "not measured
// yet"; `loudness_failed` marks a file the decoder rejected, which keeps the
// background sweep from retrying it forever. Nothing else writes these columns.

#include <algorithm>
#include <cmath>
#include <string>
#include <vector>

#include "fp/library.hpp"

namespace fp {

Json Library::loudnessStatus() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // One aggregate, split into the four counters the Settings page and the sweep
  // need (Database.swift:771-789). COALESCE keeps an empty library at 0 instead
  // of NULL.
  const Json rows = queryAll(
      tracks_,
      "SELECT COUNT(*) AS total,"
      " COALESCE(SUM(CASE WHEN loudness_lufs IS NOT NULL THEN 1 ELSE 0 END), 0) AS measured,"
      " COALESCE(SUM(CASE WHEN loudness_lufs IS NULL"
      "   AND COALESCE(loudness_failed, 0) = 0 THEN 1 ELSE 0 END), 0) AS pending,"
      " COALESCE(SUM(CASE WHEN loudness_lufs IS NULL"
      "   AND COALESCE(loudness_failed, 0) = 1 THEN 1 ELSE 0 END), 0) AS failed"
      " FROM tracks",
      {});
  Json status = Json::object();
  const Json row = firstRow(rows);
  for (const char* key : {"total", "measured", "pending", "failed"}) {
    status.set(key, row.has(key) ? row[key] : Json::integer(0));
  }
  return status;
}

Json Library::pendingLoudness(int64_t limit, bool retryFailed) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // An explicit "Analyze now" is a request to retry files a decoder rejected
  // before (Database.swift:793-798, Loudness.swift:126-134).
  if (retryFailed) resetLoudnessFailures();
  // Defensive cap: the renderer asks for a small batch and loops, but the DB
  // layer must not accept a caller-provided unlimited value (Database.swift:752).
  const int64_t capped = std::min(std::max(limit, static_cast<int64_t>(1)),
                                  static_cast<int64_t>(50));
  // D6: rows carry file_path for the analyzer, which opens the file, so the
  // value must be absolute like every other path leaving the Library.
  return absolutizeTrackRows(queryAll(
      tracks_,
      "SELECT id, file_path FROM tracks"
      " WHERE loudness_lufs IS NULL AND COALESCE(loudness_failed, 0) = 0"
      " ORDER BY id LIMIT ?",
      {Json::integer(capped)}));
}

Json Library::pendingLoudnessTrack(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (trackId <= 0) return Json();
  // Used to measure the track the user just started first, so the normalized
  // level is audible on the first play instead of whenever the id-ordered sweep
  // reaches it (Database.swift:760-769).
  const Json rows = queryAll(
      tracks_,
      "SELECT id, file_path FROM tracks"
      " WHERE id = ? AND loudness_lufs IS NULL"
      " AND COALESCE(loudness_failed, 0) = 0 LIMIT 1",
      {Json::integer(trackId)});
  Json row = firstRow(rows);
  absolutizeTrackRow(row);
  return row;
}

bool Library::updateLoudness(int64_t trackId, double lufs, double peak) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Garbage in the measurement would poison every later gain calculation; the
  // Swift guard also rejected id 0 (Database.swift:731-737).
  if (trackId <= 0 || !std::isfinite(lufs) || !std::isfinite(peak)) return false;
  // Fractional values matter here: -17.84 LUFS and a 0.93 peak were the
  // regression the Swift bind layer fixed (Database.swift:76-98), and the C++
  // binding path keeps INTEGER/FLOAT distinct.
  return runSql(tracks_,
                "UPDATE tracks SET loudness_lufs = ?, loudness_peak = ?,"
                " loudness_failed = 0, loudness_measured_at = datetime('now')"
                " WHERE id = ?",
                {Json::real(lufs), Json::real(peak), Json::integer(trackId)});
}

bool Library::markLoudnessFailed(int64_t trackId) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (trackId <= 0) return false;
  // Only a pending row may be flagged: a track that was measured afterwards
  // keeps its measurement.
  return runSql(tracks_,
                "UPDATE tracks SET loudness_failed = 1"
                " WHERE id = ? AND loudness_lufs IS NULL",
                {Json::integer(trackId)});
}

bool Library::resetLoudnessFailures() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return runSql(tracks_,
                "UPDATE tracks SET loudness_failed = 0"
                " WHERE loudness_lufs IS NULL AND loudness_failed = 1",
                {});
}

}  // namespace fp
