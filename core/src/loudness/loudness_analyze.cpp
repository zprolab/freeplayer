/* FreePlayer portable core — the background loudness sweep.
 *
 * Ported from shell/Sources/Core/Loudness.swift:110-181
 * (LoudnessAnalyzer.analyzePending) and the argument validation in
 * shell/Sources/Bridge/FPBridge+Playback.swift:63-77. This is the policy that
 * turns "the library has unmeasured rows" into a sequence of decoded,
 * measured, persisted tracks:
 *
 *   * a batch is serialized (the Swift sweep owned a dedicated serial queue,
 *     so two renderer loops could not decode the same rows twice);
 *   * limit is clamped into [1, 10] defensively (the bridge checks too);
 *   * an explicit retry clears the loudness_failed flags before the rows are
 *     read, so files an older decoder rejected are eligible again;
 *   * the track the user just started is measured first, before the id-ordered
 *     sweep, so the normalized level is audible on the first play;
 *   * a row whose path no longer resolves inside the library is marked failed
 *     rather than decoded (tampered tracks.db rows must not read arbitrary
 *     files);
 *   * a failed decode sets loudness_failed and is skipped until an explicit
 *     retry; a failed write is not a decode failure and is not flagged.
 *
 * The reply is the fresh loudnessStatus() counters plus what this batch did:
 * `analyzed`, `failedThisRun` and the `updated` rows (id, lufs, peak), so the
 * renderer can patch its in-memory rows without refetching the library.
 * [Loudness.swift:143-180]
 */
#include "fp/loudness.hpp"

#include <algorithm>
#include <cstdint>
#include <mutex>
#include <string>
#include <utility>

#include "fp/library.hpp"
#include "fp/log.hpp"
#include "fp/paths.hpp"
#include "host.hpp"

namespace fp {
namespace loudness {

/* Implemented in host_decoder.cpp: decode `path` with the host's fp_decoder
 * (open/read/close) and measure it through LoudnessAnalyzer. */
bool measureFile(const std::string& path, double* lufs, double* peak,
                 std::string* error);

namespace {

/* One sweep at a time. The Swift analyzer used a dedicated serial
 * DispatchQueue for exactly this; the lock covers the whole batch including
 * decoding, so a second request waits for the first to finish instead of
 * measuring the same rows in parallel. [Loudness.swift:117-118] */
std::mutex& sweepMutex() {
  static std::mutex mutex;
  return mutex;
}

/* The priority row (the track the user just started) moves to the front of the
 * id-ordered batch and the batch is trimmed back to `limit`. The row is
 * fetched separately because it may sort beyond the current batch.
 * [Loudness.swift:136-142] */
Json priorityFirst(Library& library, const Json& rows, int64_t priorityTrackId,
                   int64_t limit) {
  const Json priority = library.pendingLoudnessTrack(priorityTrackId);
  if (priority.isNull()) return rows;

  Json reordered = Json::array();
  reordered.push(priority);
  int64_t kept = 1;
  for (const Json& row : rows.elements()) {
    if (!row.isObject()) continue;
    if (row["id"].asInt64() == priorityTrackId) continue;  // no duplicate
    if (kept >= limit) continue;                           // trim after insert
    reordered.push(row);
    ++kept;
  }
  return reordered;
}

/* Record a row the sweep could not measure. The reason goes to the file log
 * only (the renderer sees the counters and the updated rows, exactly like the
 * Swift analyzer's DebugLog lines). [Loudness.swift:152-172] */
void markFailed(Library& library, int64_t id, const char* reason) {
  fp::log::line("LOUDNESS_FAIL",
                "id=" + std::to_string(id) + " reason=" + reason);
  library.markLoudnessFailed(id);
}

}  // namespace

Json analyzePending(Library& library, const paths::LibraryPolicy& policy,
                    const AnalyzeOptions& options) {
  std::lock_guard<std::mutex> sweepLock(sweepMutex());

  // Defensive clamp; the bridge validates its own 1..10 but the core must not
  // trust a host-supplied batch size. [FPBridge+Playback.swift:67-69]
  const int64_t limit = std::min<int64_t>(
      std::max<int64_t>(options.limit, static_cast<int64_t>(1)),
      kMaxBatchTracks);

  // A host without a decoder cannot measure anything. Report the counters with
  // an explicit reason and leave the rows pending: flagging the whole library
  // failed would hide it from a host build that can decode (and from an OS
  // update that adds support for the container).
  if (!host::hasDecoder()) {
    Json status = library.loudnessStatus();
    status.set("analyzed", Json::integer(0));
    status.set("failedThisRun", Json::integer(0));
    status.set("updated", Json::array());
    status.set("error", Json::string("decoder not available"));
    return status;
  }

  // Explicit "Analyze now": a newer OS may decode a container the earlier build
  // could not, so clear the flags before selecting rows. [Loudness.swift:129-131]
  if (options.retryFailed) {
    library.resetLoudnessFailures();
  }

  Json rows = library.pendingLoudness(limit);
  if (options.priorityTrackId > 0) {
    rows = priorityFirst(library, rows, options.priorityTrackId, limit);
  }

  Json updated = Json::array();
  int64_t failedThisRun = 0;

  for (const Json& row : rows.elements()) {
    if (!row.isObject()) continue;
    const int64_t id = row["id"].asInt64();
    if (id <= 0) continue;
    const Json& pathValue = row["file_path"];
    if (!pathValue.isString()) continue;
    const std::string path = pathValue.asString();

    // Same boundary as every other path-taking operation: a tampered DB row
    // must not make the core decode an arbitrary file. [Loudness.swift:148-157]
    if (!policy.isPathInLibrary(path)) {
      markFailed(library, id, "outside-library");
      ++failedThisRun;
      continue;
    }

    double lufs = 0.0;
    double peak = 0.0;
    std::string error;
    if (!measureFile(path, &lufs, &peak, &error)) {
      // A partial measurement is never stored: the track keeps its ReplayGain
      // tag and is skipped until an explicit retry. [Loudness.swift:158-172]
      markFailed(library, id, "undecodable");
      ++failedThisRun;
      continue;
    }

    if (!library.updateLoudness(id, lufs, peak)) {
      // The measurement succeeded but the row could not be written (DB closed
      // or the row vanished). That is not a decode failure, so loudness_failed
      // is not set: the row stays pending for the next sweep.
      ++failedThisRun;
      continue;
    }

    Json item = Json::object();
    item.set("id", Json::integer(id));
    item.set("loudness_lufs", Json::real(lufs));
    item.set("loudness_peak", Json::real(peak));
    updated.push(std::move(item));
  }

  // Fresh counters *after* the batch, plus what this batch changed. Note that
  // `failed` is the database counter (how many tracks remain unmeasurable in
  // total); this batch's own failures are reported separately as
  // failedThisRun. Swift overwrote `failed` with the run count, which made the
  // Settings page under-report files an earlier run could not decode.
  Json status = library.loudnessStatus();
  status.set("analyzed", Json::integer(static_cast<int64_t>(updated.size())));
  status.set("failedThisRun", Json::integer(failedThisRun));
  status.set("updated", std::move(updated));
  return status;
}

}  // namespace loudness
}  // namespace fp
