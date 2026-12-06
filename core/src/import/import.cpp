// FreePlayer core — import pipeline implementation.
//
// Port of shell/Sources/Bridge/ImportPipeline.swift. The three-phase shape is
// the load-bearing part: metadata extraction runs concurrently without touching
// the DB, the slow file IO runs sequentially without holding the library lock,
// and only the short insert batches take the write lock. Comments name the
// Swift lines each block reproduces.

#include "fp/import.hpp"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "fp/log.hpp"
#include "fp/media.hpp"
#include "fp/meta.hpp"
#include "fp/platform.hpp"

namespace fp {
namespace import {
namespace {

namespace fs = std::filesystem;

/// Insert batch size (ImportPipeline.swift:218). Short transactions keep the
/// tracks DB write lock away from the host's main-thread writers.
constexpr std::size_t kInsertBatchSize = 50;

// ── small path/IO helpers ──────────────────────────────────────────────────

std::string joinPath(const std::string& directory, const std::string& leaf) {
  if (directory.empty()) return leaf;
  const char last = directory.back();
  if (last == '/' || last == '\\') return directory + leaf;
  // Host paths use the platform separator; only the tracks.db relative form is
  // pinned to '/'.
  return directory + platform::separator() + leaf;
}

std::string fileNameOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

bool startsWithDot(const std::string& name) {
  return !name.empty() && name.front() == '.';
}

bool isSpace(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

/// Swift `trimmingCharacters(in: .whitespacesAndNewlines)` for the ASCII subset
/// (the metadata parsers already trimmed their tag values; this only has to
/// decide whether an embedded lyrics value is empty).
bool isBlank(const std::string& text) {
  for (char c : text) {
    if (!isSpace(c)) return false;
  }
  return true;
}

/// Atomic UTF-8 text write (Swift `String.write(to:atomically:true,
/// encoding:.utf8)`): write a sibling temp file, then rename it over the
/// destination so a reader never sees a half-written .lrc.
bool writeTextFileAtomic(const std::string& path, const std::string& text,
                         std::string* error) {
  static std::atomic<uint64_t> counter{0};
  const std::string temporary =
      path + ".fp-tmp-" + std::to_string(platform::nowMillis()) + "-" +
      std::to_string(counter.fetch_add(1));
  {
    std::ofstream out(temporary, std::ios::binary | std::ios::trunc);
    if (!out) {
      if (error != nullptr) *error = "cannot open " + temporary;
      return false;
    }
    out.write(text.data(), static_cast<std::streamsize>(text.size()));
    out.flush();
    if (!out) {
      out.close();
      std::error_code ignored;
      fs::remove(temporary, ignored);
      if (error != nullptr) *error = "write failed: " + path;
      return false;
    }
  }
  std::error_code renameError;
  fs::rename(temporary, path, renameError);
  if (renameError) {
    std::error_code typeError;
    if (fs::is_directory(path, typeError)) {
      // A directory where the file belongs: rename cannot succeed (EISDIR),
      // exactly like Data.write(.atomic) in the Swift shell.
      std::error_code ignored;
      fs::remove(temporary, ignored);
      if (error != nullptr) *error = renameError.message();
      return false;
    }
    // Windows cannot always replace an existing file with rename(); the
    // remove+rename retry keeps the same observable contract.
    std::error_code ignored;
    fs::remove(path, ignored);
    renameError.clear();
    fs::rename(temporary, path, renameError);
  }
  if (renameError) {
    std::error_code ignored;
    fs::remove(temporary, ignored);
    if (error != nullptr) *error = renameError.message();
    return false;
  }
  return true;
}

// ── row payloads ───────────────────────────────────────────────────────────

/// Database defaults for an untagged file. TrackMeta keeps "" for "no tag"
/// (meta.hpp contract); the Swift extractor substituted these strings before
/// the import pipeline ever saw the dictionary (Metadata.swift:676-677).
std::string defaultArtist(const meta::TrackMeta& value) {
  return value.artist.empty() ? std::string("Unknown Artist") : value.artist;
}

std::string defaultAlbum(const meta::TrackMeta& value) {
  return value.album.empty() ? std::string("Unknown Album") : value.album;
}

/// The tracks row the Swift pipeline built out of the extractor's dictionary
/// (ImportPipeline.swift:196-207): metadata columns + file_path/file_name, the
/// materialized cover and its provenance, ReplayGain, and artwork stripped.
/// `lyrics` travels separately because it is not a column — it only feeds the
/// post-commit baseline writer.
Json buildTrackRow(const meta::TrackMeta& value, const std::string& targetPath,
                   const std::string& baseName, const std::string& coverPath) {
  Json row = Json::object();
  row.set("title", Json::string(value.title));
  row.set("artist", Json::string(defaultArtist(value)));
  row.set("album", Json::string(defaultAlbum(value)));
  // Absent numbers are -1 in TrackMeta; the Swift dictionary used NSNull for
  // "0 == absent", so both map to SQL NULL here.
  row.set("track_number",
          value.trackNumber > 0 ? Json::integer(value.trackNumber) : Json());
  row.set("disc_number",
          value.discNumber > 0 ? Json::integer(value.discNumber) : Json());
  row.set("genre", value.genre.empty() ? Json() : Json::string(value.genre));
  row.set("year", value.year > 0 ? Json::integer(value.year) : Json());
  row.set("duration", Json::real(value.duration));
  row.set("file_path", Json::string(targetPath));
  row.set("file_name", Json::string(baseName));
  row.set("file_size", Json::integer(value.fileSize));
  row.set("file_format", Json::string(value.fileFormat));
  // TrackMeta carries bps; the tracks column (and the UI's "<n> kbps" label)
  // is kbps, so divide before writing — the documented pre-existing debt in
  // docs/multi-platform-shell-plan.md:486.
  const int64_t bitrateKbps = value.bitrate / 1000;
  row.set("bitrate", bitrateKbps > 0 ? Json::integer(bitrateKbps) : Json());
  row.set("sample_rate",
          value.sampleRate > 0 ? Json::integer(value.sampleRate) : Json());
  row.set("channels", value.channels > 0 ? Json::integer(value.channels) : Json());
  // Only a cover that actually landed on disk is "from file"; an artwork write
  // failure must not be recorded as a source (ImportPipeline.swift:189-201).
  row.set("cover_path", coverPath.empty() ? Json() : Json::string(coverPath));
  row.set("cover_source", coverPath.empty() ? Json() : Json::string("file"));
  row.set("replaygain_gain", Json::real(value.replayGainGain));
  row.set("replaygain_peak", Json::real(value.replayGainPeak));
  row.set("meta_source",
          Json::string(value.metaSource.empty() ? "filename" : value.metaSource));
  return row;
}

// ── pipeline stages ────────────────────────────────────────────────────────

struct ExtractItem {
  bool attempted = false;  // false = rejected in phase 1 (non-audio)
  bool ok = false;
  meta::TrackMeta value;
};

struct PreparedRow {
  Json row;
  std::string targetPath;
  std::string embeddedLyrics;
  bool wasNew = false;
};

void appendError(std::vector<Json>* errors, const std::string& file,
                 const std::string& message) {
  Json entry = Json::object();
  entry.set("file", Json::string(file));
  entry.set("error", Json::string(message));
  errors->push_back(entry);
}

/// Persist the lyrics the audio file carries as the track's baseline
/// (ImportPipeline.swift:263-290). Runs after the batch COMMIT: writing .lrc
/// files for rows a rolled-back batch never inserted would leave orphans.
///
/// Order: a `.lrc` sitting next to the audio is a file-provided baseline too
/// and wins, then the lyrics embedded in the file are written to the host's
/// `<stem>.<id>.lrc` slot and recorded as source "file".
void applyLyricsBaseline(Library& library, const paths::LibraryPolicy& policy,
                         const PreparedRow& prepared) {
  const int64_t trackId = library.trackIdByPath(prepared.targetPath);
  if (trackId <= 0) return;
  const std::string sidecar = meta::findSidecarLrc(prepared.targetPath);
  if (!sidecar.empty()) {
    library.setTrackLrc(trackId, Json::string(sidecar), Json::string("sidecar"));
    log::line("import",
              "IMPORT_LYRICS_BASELINE path=" + prepared.targetPath + " source=sidecar");
    return;
  }
  if (isBlank(prepared.embeddedLyrics)) return;
  const std::string destination = policy.autoLrcPath(prepared.targetPath, trackId);
  if (!policy.isPathInLibrary(destination)) return;
  std::string writeError;
  if (!writeTextFileAtomic(destination, prepared.embeddedLyrics, &writeError)) {
    log::line("import", "IMPORT_LYRICS_FAIL path=" + prepared.targetPath +
                            " error=" + writeError);
    return;
  }
  library.setTrackLrc(trackId, Json::string(destination), Json::string("file"));
  log::line("import",
            "IMPORT_LYRICS_BASELINE path=" + prepared.targetPath + " source=file");
}

/// Phase 1: extract metadata for every audio file with bounded parallelism
/// (ImportPipeline.swift:76-107). Results are kept in input order so the rest
/// of the pipeline is deterministic, which the Swift completion-order append
/// was not.
void extractAll(const std::vector<std::string>& files,
                const std::vector<std::size_t>& indexes,
                std::vector<ExtractItem>* extracted) {
  if (indexes.empty()) return;
  const unsigned hardware = std::thread::hardware_concurrency();
  const std::size_t wanted = hardware == 0 ? 2 : hardware;
  const std::size_t threadCount = std::min(wanted, indexes.size());
  std::atomic<std::size_t> next{0};
  auto worker = [&files, &indexes, &extracted, &next]() {
    for (;;) {
      const std::size_t slot = next.fetch_add(1);
      if (slot >= indexes.size()) return;
      const std::size_t index = indexes[slot];
      ExtractItem& item = (*extracted)[index];
      std::string extractError;
      item.ok = meta::extract(files[index], &item.value, &extractError);
      item.attempted = true;
    }
  };
  std::vector<std::thread> threads;
  threads.reserve(threadCount > 0 ? threadCount - 1 : 0);
  for (std::size_t i = 1; i < threadCount; ++i) {
    try {
      threads.emplace_back(worker);
    } catch (...) {
      // Thread creation failure degrades to fewer workers, never to lost work:
      // the atomic index keeps every file covered exactly once.
      break;
    }
  }
  worker();
  for (std::thread& thread : threads) thread.join();
}

}  // namespace

// ── scan ───────────────────────────────────────────────────────────────────

namespace detail {

std::string safePathComponent(const std::string& value) {
  // Legacy seam kept for import_scan_test.cpp (declared in fp/import.hpp). The
  // real import pipeline now uses paths::sanitizeName(), which also handles
  // backslashes, Windows device names and the byte cap; do not add callers.
  // ImportPipeline.swift:54-59: replace path separators AND "."/".."
  // components with underscores so a ".." tag can never escape the library.
  std::string out;
  std::size_t start = 0;
  bool first = true;
  for (;;) {
    const std::size_t slash = value.find('/', start);
    const std::string component =
        slash == std::string::npos ? value.substr(start)
                                   : value.substr(start, slash - start);
    if (!first) out.push_back('_');
    first = false;
    if (component == "." || component == "..") {
      out.push_back('_');
    } else {
      out += component;
    }
    if (slash == std::string::npos) break;
    start = slash + 1;
  }
  return out;
}

ScanResult scanAudioFilesWithLimits(const std::string& root,
                                    const ScanLimits& limits) {
  ScanResult result;
  if (root.empty()) return result;
  std::error_code ec;
  // FileManager.enumerator(atPath:) on a non-directory produces nothing.
  if (!fs::is_directory(root, ec) || ec) return result;

  struct Frame {
    fs::directory_iterator it;
    fs::directory_iterator end;
  };
  std::vector<Frame> stack;
  auto pushFrame = [&stack](const std::string& directory) -> bool {
    std::error_code frameError;
    // Unreadable subdirectories are skipped rather than aborting the scan,
    // like the Swift `try? attributesOfItem` continuing past them.
    fs::directory_iterator it(directory,
                              fs::directory_options::skip_permission_denied,
                              frameError);
    if (frameError) return false;
    stack.push_back(Frame{std::move(it), fs::directory_iterator()});
    return true;
  };
  if (!pushFrame(root)) return result;

  const int64_t startedAt = platform::nowMillis();
  while (!stack.empty()) {
    Frame& frame = stack.back();
    if (frame.it == frame.end) {
      stack.pop_back();
      continue;
    }
    std::error_code stepError;
    const fs::directory_entry entry = *frame.it;
    frame.it.increment(stepError);
    if (stepError) {
      frame.it = fs::directory_iterator();
      continue;
    }

    // S7 cap check BEFORE the entry is processed (ImportPipeline.swift:31-36):
    // the entry that trips the cap is not considered.
    ++result.scannedCount;
    const int64_t elapsed = platform::nowMillis() - startedAt;
    if (result.scannedCount >= limits.maxEntries ||
        elapsed >= limits.deadlineMillis) {
      result.truncated = true;
      break;
    }

    const std::string path = entry.path().string();
    const std::string name = entry.path().filename().string();
    std::error_code statusError;
    const fs::file_status status = entry.symlink_status(statusError);
    // symlink_status() does not follow links, so a symlinked directory is a
    // file here: FileManager.enumerator also yields it without descending
    // (attributesOfItem reported .typeSymbolicLink to the Swift scan).
    const bool isDirectory = !statusError && fs::is_directory(status);
    if (isDirectory) {
      if (startsWithDot(name)) continue;  // hidden dir: do not descend
      // Depth-first, like the Foundation enumerator: descend immediately and
      // pick up the siblings afterwards.
      pushFrame(path);
      continue;  // `frame` may be invalidated by the push; do not touch it.
    }
    if (startsWithDot(name)) continue;  // hidden file
    if (meta::isAudioFile(path)) result.files.push_back(path);
  }
  return result;
}

}  // namespace detail

ScanResult scanAudioFiles(const std::string& root) {
  return detail::scanAudioFilesWithLimits(root, detail::ScanLimits{});
}

// ── full import ────────────────────────────────────────────────────────────

Json runImport(Library& library, const paths::LibraryPolicy& policy,
               const std::vector<std::string>& files,
               const std::string& storedLibrary, const std::string& importMode) {
  log::line("import", "IMPORT_PIPELINE_START count=" + std::to_string(files.size()) +
                          " library=" + storedLibrary + " mode=" + importMode);

  std::vector<Json> errors;
  std::vector<ExtractItem> extracted(files.size());

  // ── Phase 1: only audio files may enter the library (S3b), then extract
  // metadata concurrently (H4/P7). ─────────────────────────────────────────
  std::vector<std::size_t> extractIndexes;
  extractIndexes.reserve(files.size());
  for (std::size_t i = 0; i < files.size(); ++i) {
    if (!meta::isAudioFile(files[i])) {
      log::line("import",
                "IMPORT_FILE_SKIP path=" + files[i] + " reason=not-audio");
      appendError(&errors, files[i], "not an audio file");
      continue;
    }
    extractIndexes.push_back(i);
  }
  extractAll(files, extractIndexes, &extracted);

  // ── Phase 2: copy/symlink + build the rows WITHOUT holding the DB lock
  // (ImportPipeline.swift:109-212). ────────────────────────────────────────
  std::vector<PreparedRow> prepared;
  prepared.reserve(extractIndexes.size());
  int64_t imported = 0;
  int64_t skipped = 0;

  for (std::size_t i = 0; i < files.size(); ++i) {
    const ExtractItem& item = extracted[i];
    if (!item.attempted) continue;  // non-audio: already reported
    const std::string& filePath = files[i];
    if (!item.ok) {
      log::line("import",
                "IMPORT_FILE_FAIL path=" + filePath + " reason=unreadable-audio");
      appendError(&errors, filePath, "Unreadable audio file");
      continue;
    }
    const meta::TrackMeta& value = item.value;
    const std::string baseName = fileNameOf(filePath);
    // S4/D6: one portable component per tag value. paths::sanitizeName() is the
    // single cross-OS rule set (forbidden bytes — including '\\' on POSIX and
    // '/' everywhere —, Windows reserved device names, trailing dots/spaces,
    // byte cap). The old local helper only split on '/', so a macOS tag with a
    // backslash ("AC\\DC") survived into the directory name and
    // toStoredRelative() later rewrote that '\\' to '/', changing the path
    // structure between disk and tracks.db. Empty tags already became
    // "Unknown Artist"/"Unknown Album" above; sanitizeName() additionally maps
    // an all-forbidden value to "unknown" instead of an empty component.
    const std::string artist = paths::sanitizeName(defaultArtist(value), policy.style);
    const std::string album = paths::sanitizeName(defaultAlbum(value), policy.style);
    // NSString.path(withComponents:) let an empty tag produce a doubled
    // separator; normalize() collapses it (the filesystem treats both
    // spellings alike) so the stored file_path stays canonical.
    const std::string albumDir = paths::normalize(
        joinPath(joinPath(storedLibrary, artist), album), policy.style);
    // S4: belt-and-braces — the sanitized directory must still be inside the
    // library before anything is created (ImportPipeline.swift:127-133).
    if (!policy.isPathInLibrary(albumDir)) {
      log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                              " reason=unsafe-album-path target=" + albumDir);
      appendError(&errors, filePath, "unsafe album path");
      continue;
    }
    std::error_code fileError;
    if (!fs::exists(albumDir, fileError)) {
      fileError.clear();
      fs::create_directories(albumDir, fileError);
      if (fileError) {
        log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                                " reason=create-directory error=" +
                                fileError.message());
        appendError(&errors, filePath, fileError.message());
        continue;
      }
    }

    const std::string targetPath = joinPath(albumDir, baseName);
    fileError.clear();
    const bool exists = fs::exists(targetPath, fileError);
    if (!exists) {
      if (importMode == "symlink") {
        std::string linkError;
        if (!platform::createSymlink(targetPath, filePath, &linkError)) {
          log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                                  " reason=copy-or-link target=" + targetPath +
                                  " error=" + linkError);
          appendError(&errors, filePath, linkError);
          continue;
        }
      } else if (platform::isSymlink(filePath)) {
        // FileManager.copyItem copies the LINK itself, not its target (verified
        // against the Swift shell), so a symlinked source stays a symlink in
        // the library and its trust record below keeps the policy happy.
        std::string linkError;
        if (!platform::createSymlink(targetPath, platform::symlinkTarget(filePath),
                                     &linkError)) {
          log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                                  " reason=copy-or-link target=" + targetPath +
                                  " error=" + linkError);
          appendError(&errors, filePath, linkError);
          continue;
        }
      } else {
        fileError.clear();
        if (!fs::copy_file(filePath, targetPath, fs::copy_options::none, fileError) ||
            fileError) {
          log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                                  " reason=copy-or-link target=" + targetPath +
                                  " error=" + fileError.message());
          appendError(&errors, filePath, fileError.message());
          continue;
        }
      }
    }

    // S3e (ImportPipeline.swift:162-187): a library entry that is a symlink —
    // created by symlink mode, copied from a symlinked source, or already
    // present — gets its RESOLVED target recorded, because
    // LibraryPolicy::isPathInLibrary accepts exactly that. A pre-existing link
    // that resolves elsewhere is not ours to trust and stays an error.
    if (platform::isSymlink(targetPath)) {
      const std::string resolved = platform::canonicalize(targetPath);
      if (exists) {
        const std::string sourceResolved = platform::canonicalize(filePath);
        if (resolved != sourceResolved) {
          log::line("import", "IMPORT_FILE_FAIL path=" + filePath +
                                  " reason=existing-symlink-points-elsewhere"
                                  " target=" + targetPath + " resolved=" + resolved);
          appendError(&errors, filePath,
                      "existing symlink points to a different file");
          continue;
        }
        log::line("import",
                  "IMPORT_FILE_REUSE_LINK source=" + filePath + " target=" + targetPath);
      }
      if (!resolved.empty()) library.recordSymlink(targetPath, resolved);
    }

    // Cover art -> <albumDir>/.covers/cover.jpg, the album's shared cover
    // (also what resetTrackFromFile re-points to).
    std::string coverPath;
    if (!value.artwork.bytes.empty()) {
      coverPath = media::writeEmbeddedCover(value.artwork.bytes, targetPath);
    }

    PreparedRow row;
    row.row = buildTrackRow(value, targetPath, baseName, coverPath);
    row.targetPath = targetPath;
    row.embeddedLyrics = value.lyrics;
    row.wasNew = !exists;
    prepared.push_back(std::move(row));
    log::line("import", "IMPORT_FILE_READY source=" + filePath +
                            " target=" + targetPath +
                            (exists ? " existed=true" : " existed=false"));
    if (exists) {
      ++skipped;
    } else {
      ++imported;
    }
  }

  // ── Phase 3: batched inserts (ImportPipeline.swift:214-252). A failed row
  // rolls the whole batch back; only the rows that were NEW in that batch are
  // un-counted as imported, and every row of the batch is reported. The
  // copied files stay on disk so a later re-import reuses them. ─────────────
  for (std::size_t start = 0; start < prepared.size(); start += kInsertBatchSize) {
    const std::size_t end = std::min(start + kInsertBatchSize, prepared.size());
    bool committed = false;
    {
      Library::Transaction transaction(library,
                                       Library::Transaction::Domain::Tracks);
      std::string transactionError;
      if (transaction.begin(&transactionError)) {
        bool insertedAll = true;
        for (std::size_t i = start; i < end; ++i) {
          if (!library.upsertTrack(prepared[i].row, nullptr)) {
            insertedAll = false;
            break;
          }
        }
        if (insertedAll) committed = transaction.commit(&transactionError);
        // The destructor rolls back anything that did not commit.
      }
    }
    if (committed) {
      // Lyrics files are a side effect of the committed row; writing them after
      // COMMIT means a rolled-back batch cannot leave orphan .lrc files.
      for (std::size_t i = start; i < end; ++i) {
        applyLyricsBaseline(library, policy, prepared[i]);
      }
    } else {
      log::line("import", "IMPORT_DB_BATCH_FAIL rows=" +
                              std::to_string(end - start));
      for (std::size_t i = start; i < end; ++i) {
        if (prepared[i].wasNew) --imported;
        appendError(&errors, prepared[i].targetPath, "database insert failed");
      }
    }
  }

  Json errorArray = Json::array();
  for (const Json& error : errors) errorArray.push(error);
  Json result = Json::object();
  result.set("imported", Json::integer(imported));
  result.set("skipped", Json::integer(skipped));
  result.set("errors", errorArray);
  log::line("import", "IMPORT_PIPELINE_DONE imported=" + std::to_string(imported) +
                          " skipped=" + std::to_string(skipped) +
                          " errors=" + std::to_string(errors.size()));
  return result;
}

}  // namespace import
}  // namespace fp
