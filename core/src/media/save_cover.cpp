// FreePlayer core — saving a plugin-downloaded cover image.
//
// Port of the `saveCover` handler in shell/Sources/Bridge/FPBridge+Media.swift:113-163.
//
// What moved into the core is the policy: the size guards, strict base64
// decoding, the destination name (`.covers/cover-<trackId>.jpg`), the path
// policy check, the atomic write and the DB bookkeeping (source "plugin").
// What stayed in the host is the image work: CGImageSource/CGImageDestination
// on macOS, WIC on Windows. The host codec validates the type allowlist
// (JPEG/PNG/WebP/HEIC in the Swift version), decodes it and re-encodes JPEG at
// its own quality (q0.85 today); the core never parses image headers itself.
//
// The write helpers mirror writeEmbeddedCover's file-local ones in media.cpp:
// the `.covers` directory is created when missing and the file is written
// atomically (sibling temp file + rename) so a crash cannot leave a truncated
// cover behind. They are duplicated because media.cpp keeps them private and
// this module must not change that file's behaviour.

#include "fp/media.hpp"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>

#include "../host.hpp"
#include "fp/log.hpp"
#include "fp/platform.hpp"
#include "fp/platform.hpp"

namespace fp {
namespace media {
namespace {

namespace fs = std::filesystem;

using Bytes = std::string;

// FPBridge+Media.swift:124-128: 7 MiB of base64 TEXT is rejected before
// decoding (Foundation allocates ~3/4 of the input length first, so checking
// the decoded size afterwards let an oversize payload allocate), and the
// decoded image is capped at 5 MiB.
constexpr std::size_t kMaxBase64Bytes = 7 * 1024 * 1024;
constexpr std::size_t kMaxImageBytes = 5 * 1024 * 1024;

std::string joinPath(const std::string& directory, const std::string& leaf) {
  if (directory.empty()) return leaf;
  const char last = directory.back();
  if (last == '/' || last == '\\') return directory + leaf;
  return directory + platform::separator() + leaf;
}

/// Directory part of a path ("" when there is no separator), i.e.
/// NSString.deletingLastPathComponent for the forms the library produces.
std::string directoryOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return std::string();
  if (slash == 0) return path.substr(0, 1);
  return path.substr(0, slash);
}

Json failureReply() {
  Json reply = Json::object();
  reply.set("success", Json::boolean(false));
  return reply;
}

// ── strict base64 (no third-party dependency) ──────────────────────────────

/// Value of one base64 alphabet character, -1 for anything else, -2 for '='.
int base64Value(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  if (c == '=') return -2;
  return -1;
}

/// Strict standard-alphabet base64. Rejects missing/extra padding, '=' in the
/// middle, whitespace/newlines and any character outside the alphabet, which is
/// what `Data(base64Encoded:)` with the default options accepted (it required
/// correct padding and no unknown characters). Non-zero trailing bits in the
/// final quantum are tolerated, as Foundation's decoder tolerated them.
bool base64Decode(const std::string& text, Bytes* out) {
  if (text.empty() || text.size() % 4 != 0) return false;
  Bytes decoded;
  decoded.reserve(text.size() / 4 * 3);
  for (std::size_t i = 0; i < text.size(); i += 4) {
    const int a = base64Value(text[i]);
    const int b = base64Value(text[i + 1]);
    const int c = base64Value(text[i + 2]);
    const int d = base64Value(text[i + 3]);
    const bool last = i + 4 == text.size();
    // The first two characters of a quantum always carry data.
    if (a < 0 || b < 0) return false;
    if (c == -2) {
      // "xx==": two padding characters, only in the final quantum.
      if (d != -2 || !last) return false;
      decoded.push_back(static_cast<char>((a << 2) | (b >> 4)));
      continue;
    }
    if (c < 0) return false;
    if (d == -2) {
      // "xxx=": one padding character, only in the final quantum.
      if (!last) return false;
      decoded.push_back(static_cast<char>((a << 2) | (b >> 4)));
      decoded.push_back(static_cast<char>(((b & 0x0F) << 4) | (c >> 2)));
      continue;
    }
    if (d < 0) return false;
    decoded.push_back(static_cast<char>((a << 2) | (b >> 4)));
    decoded.push_back(static_cast<char>(((b & 0x0F) << 4) | (c >> 2)));
    decoded.push_back(static_cast<char>(((c & 0x03) << 6) | d));
  }
  *out = std::move(decoded);
  return true;
}

// ── atomic write (same contract as media.cpp's writeFileBytesAtomic) ───────

bool writeFileBytesAtomic(const std::string& path, const Bytes& bytes,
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
    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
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
      // exactly like Data.write(options:.atomic) in the Swift shell.
      std::error_code ignored;
      fs::remove(temporary, ignored);
      if (error != nullptr) *error = renameError.message();
      return false;
    }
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

}  // namespace

Json saveCover(Library& library, const paths::LibraryPolicy& policy,
               int64_t trackId, const std::string& base64) {
  // FPBridge+Media.swift:115-121: unknown track, empty payload or a row with no
  // file_path is a plain `{"success":false}` — the handler never surfaced an
  // error string.
  const Json track = library.getTrack(trackId);
  if (!track.isObject()) return failureReply();
  const std::string audioPath = track.getString("file_path");
  if (audioPath.empty() || base64.empty()) return failureReply();

  // Size guard BEFORE decoding (FPBridge+Media.swift:122-128).
  if (base64.size() > kMaxBase64Bytes) return failureReply();
  Bytes image;
  if (!base64Decode(base64, &image)) return failureReply();
  if (image.size() > kMaxImageBytes) return failureReply();

  // The host validates the image type and re-encodes it as JPEG; no codec
  // installed means the host cannot accept covers yet, so the reply is the same
  // failure shape (a zeroed fp_host_services entry disables the feature by
  // design, see fp/core.h).
  Bytes jpeg;
  if (!host::imageToJpeg(image, &jpeg) || jpeg.empty()) return failureReply();

  // Destination: the album directory's shared covers folder, one file per track
  // (FPBridge+Media.swift:146-152).
  const std::string coverDirectory = joinPath(directoryOf(audioPath), ".covers");
  const std::string coverPath =
      joinPath(coverDirectory, "cover-" + std::to_string(trackId) + ".jpg");

  // The Swift handler created the directory first and checked the policy on the
  // resulting file path afterwards; the policy check comes first here so a row
  // outside the library cannot even cause a directory creation there. The reply
  // is identical for every rejected case.
  if (!policy.isPathInLibrary(coverPath)) return failureReply();

  std::error_code directoryError;
  if (!fs::exists(coverDirectory, directoryError)) {
    fs::create_directories(coverDirectory, directoryError);
    std::error_code verifyError;
    if (!fs::is_directory(coverDirectory, verifyError)) return failureReply();
  }

  std::string writeError;
  if (!writeFileBytesAtomic(coverPath, jpeg, &writeError)) {
    log::line("media", "cover save failed: " + coverPath + " error=" + writeError);
    return failureReply();
  }

  // Recorded as "plugin": every caller is a plugin/online backend, so the
  // file-embedded baseline stays distinguishable (FPBridge+Media.swift:160-161).
  if (!library.setTrackCover(trackId, Json::string(coverPath),
                             Json::string("plugin"))) {
    return failureReply();
  }

  Json reply = Json::object();
  reply.set("success", Json::boolean(true));
  reply.set("coverPath", Json::string(coverPath));
  return reply;
}

}  // namespace media
}  // namespace fp
