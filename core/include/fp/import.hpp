// FreePlayer core — library import pipeline (port of
// shell/Sources/Bridge/ImportPipeline.swift).
//
// Two entry points, both synchronous and safe to run on a worker thread (the
// host's bridge dispatcher does exactly that):
//   * scanAudioFiles() — the trusted-root recursive scan with the S7 caps;
//   * runImport()      — extract → copy/symlink → batched insert.
//
// Threading contract, inherited from the Swift pipeline and load-bearing:
//   * phase 1 extracts metadata concurrently with bounded parallelism (no DB
//     access, no file writes);
//   * phase 2 does the file IO (mkdir/copy/symlink/cover write) sequentially
//     and builds the row payloads — still no DB access, so a long copy cannot
//     hold the library write lock and stall the host's main-thread writers;
//   * phase 3 inserts in batches of 50, one Library::Transaction per batch
//     (short write-lock windows), and only touches the DB there.
//
// The import module owns no policy of its own: containment is delegated to the
// paths::LibraryPolicy the host builds (Core::makePolicy()), so the symlink
// trust records in the config DB decide whether an existing library link is
// accepted — the same injection Paths.isPathInLibrary used.
#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/paths.hpp"

namespace fp {
namespace import {

/// P2 scan result: the files found plus the truncation facts the UI warns
/// about (ImportPipeline.swift:14-20).
struct ScanResult {
  std::vector<std::string> files;
  bool truncated = false;
  int64_t scannedCount = 0;
};

/// Recursive audio-file scan of `root` (ImportPipeline.swift:24-50).
///
/// Hidden files are skipped, hidden directories are not descended into (their
/// entries are still counted as scanned), non-audio extensions are ignored, and
/// symbolic links are never followed — a symlink to a directory is treated as a
/// file, exactly as FileManager.attributesOfItem reported it to the Swift
/// enumerator. The cap is 100000 enumerated entries or 60 seconds, whichever
/// comes first; hitting it reports `truncated = true` and drops the entry that
/// tripped the cap (the Swift check runs before the entry is processed).
///
/// `root` need not exist: a missing or unreadable root yields an empty result
/// with `scannedCount = 0`.
ScanResult scanAudioFiles(const std::string& root);

/// Full import (ImportPipeline.swift:63-261).
///
/// Returns `{"imported":n,"skipped":n,"errors":[{"file":..,"error":..}]}`.
/// `imported` counts newly created rows, `skipped` counts files whose target
/// already existed (the row is still upserted, the file is never overwritten).
/// Every per-file failure is reported instead of being dropped:
///   "not an audio file", "Unreadable audio file", "unsafe album path", the
///   filesystem error text for a failed mkdir/copy/link, "existing symlink
///   points to a different file", and "database insert failed" (one entry per
///   row of a batch that rolled back, using the library target path).
///
/// `storedLibrary` is the absolute library root the album directories are built
/// under (the `library_dir` setting); `policy` is the containment policy for
/// that same root. `importMode` is "symlink" for links and anything else for
/// copies (the bridge validates the setting and falls back to "copy").
///
/// Ordering: errors are reported in `files` order (the Swift pipeline appended
/// them in extraction-completion order, which was racy); rows are inserted in
/// `files` order.
Json runImport(Library& library, const paths::LibraryPolicy& policy,
               const std::vector<std::string>& files,
               const std::string& storedLibrary, const std::string& importMode);

namespace detail {

/// Test seam for scanAudioFiles(): the S7 caps are injectable so the 100000
/// entry / 60 second limits can be exercised without creating 100000 files or
/// waiting. Production callers must use scanAudioFiles().
///
/// The deadline test is `elapsedMillis >= deadlineMillis` (the Swift pipeline
/// used `> 60.0` seconds; the sub-millisecond difference is immaterial and a
/// 0 ms deadline makes the boundary reachable in a test).
struct ScanLimits {
  int64_t maxEntries = 100000;
  int64_t deadlineMillis = 60000;
};

ScanResult scanAudioFilesWithLimits(const std::string& root,
                                    const ScanLimits& limits);

/// S4 safe album/artist directory component (ImportPipeline.swift:52-59):
/// split on '/', replace "." and ".." components with "_", re-join with "_".
/// An empty input stays empty (the caller applies the "Unknown Artist" /
/// "Unknown Album" defaults first, so an empty component is not reachable from
/// a tag). Exposed for tests; the import flow is its only production caller.
std::string safePathComponent(const std::string& value);

}  // namespace detail
}  // namespace import
}  // namespace fp
