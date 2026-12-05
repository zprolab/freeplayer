// FreePlayer core — reading a track's lyrics for the renderer.
//
// Port of the `getLrc` handler in shell/Sources/Bridge/FPBridge+Media.swift:31-60
// together with Metadata.findSidecarLrc (shell/Sources/Core/Metadata.swift:48-73,
// exposed here as fp::meta::findSidecarLrc).
//
// The Swift handler did the encoding fallback itself (String(data:, .utf8) ??
// String(data:, Metadata.gb18030)); that chain now lives behind the host text
// decoder (UTF-8 -> GB18030 -> Shift_JIS -> EUC-KR -> Big5, see fp/core.h), so
// this file owns only the policy: which path may be read, in which order, and
// what the reply shape is.

#include "fp/media.hpp"
#include "fp/meta.hpp"

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <system_error>

#include "../host.hpp"


namespace fp {
namespace media {
namespace {

namespace fs = std::filesystem;

using Bytes = std::string;

/// Read a regular file completely. Directories and unreadable files fail, which
/// is what Data(contentsOf:) did (it also failed for a directory).
bool readFileBytes(const std::string& path, Bytes* out) {
  std::error_code typeError;
  if (!fs::is_regular_file(path, typeError) || typeError) return false;
  std::ifstream in(path, std::ios::binary);
  if (!in) return false;
  Bytes bytes((std::istreambuf_iterator<char>(in)),
              std::istreambuf_iterator<char>());
  if (in.bad()) return false;
  *out = std::move(bytes);
  return true;
}

/// Registered `lrc_path` as text, or "" when none is recorded (JSON null).
std::string recordedLrcPath(Library& library, int64_t trackId) {
  const Json recorded = library.trackLrc(trackId);
  return recorded.isString() ? recorded.asString() : std::string();
}

/// The recorded provenance source as text, or "" when absent.
std::string recordedSource(Library& library, int64_t trackId) {
  const Json source = library.trackLyricsSource(trackId);
  return source.isString() ? source.asString() : std::string();
}

std::string trackFilePath(Library& library, int64_t trackId) {
  const Json row = library.getTrack(trackId);
  if (!row.isObject()) return std::string();
  return row.getString("file_path");
}

}  // namespace

Json getLrc(Library& library, const paths::LibraryPolicy& policy,
            int64_t trackId) {
  // 1. The recorded path wins. FPBridge+Media.swift:34-35 reads lrc_path and
  //    lyrics_source; a recorded-but-missing file is NOT replaced by disk
  //    discovery, so the null reply below is final for that case.
  std::string lrcPath = recordedLrcPath(library, trackId);
  std::string source = recordedSource(library, trackId);

  // 2. Only when nothing is recorded: look for a sidecar next to the audio.
  //    It is a file baseline that was never written to the DB, so it only gets
  //    the "sidecar" label when the row carries no source at all
  //    (FPBridge+Media.swift:36-44).
  if (lrcPath.empty()) {
    const std::string audioPath = trackFilePath(library, trackId);
    if (!audioPath.empty()) {
      const std::string sidecar = meta::findSidecarLrc(audioPath);
      if (!sidecar.empty()) {
        lrcPath = sidecar;
        if (source.empty()) source = "sidecar";
      }
    }
  }

  if (lrcPath.empty()) return Json();

  // 3. Never read outside the library. The Swift handler checked file existence
  //    first and the policy second (FPBridge+Media.swift:45-48); the policy is
  //    checked first here so a path outside the library is not even stat'ed.
  //    Both orders produce JSON null for the rejected cases.
  if (!policy.isPathInLibrary(lrcPath)) return Json();

  Bytes raw;
  if (!readFileBytes(lrcPath, &raw)) return Json();

  // 4. The host applies the encoding chain; -1 means "no encoding matched", and
  //    a host without a text decoder leaves the renderer without lyrics rather
  //    than serving mojibake. An empty file is the one case the core resolves
  //    itself: every encoding decodes zero bytes to the empty string (Swift's
  //    String(data:, .utf8) succeeded), while a host decoder may reject a
  //    zero-length input.
  std::string content;
  if (!raw.empty() && !host::decodeText(raw, &content)) return Json();

  // 5. Swift's reply: ["content": decoded, "path": lrcPath, "source": source].
  Json reply = Json::object();
  reply.set("content", Json::string(content));
  reply.set("path", Json::string(lrcPath));
  reply.set("source", source.empty() ? Json() : Json::string(source));
  return reply;
}

}  // namespace media
}  // namespace fp
