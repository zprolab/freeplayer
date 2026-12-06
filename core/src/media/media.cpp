// FreePlayer core — cover-art and lyrics-file implementation.
//
// Port of shell/Sources/Bridge/FPBridge+Media.swift (getCover / setLrc /
// saveLrcContent / removeLrc) and the reset-from-file flow in
// FPBridge+Tracks.swift:86-147, with Metadata.writeEmbeddedCover's
// reuse-or-replace semantics (Metadata.swift:519-541).

#include "fp/media.hpp"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <utility>

#include "fp/log.hpp"
#include "fp/meta.hpp"
#include "fp/platform.hpp"

namespace fp {
namespace media {
namespace {

namespace fs = std::filesystem;

// ── small path/IO helpers ──────────────────────────────────────────────────

std::string joinPath(const std::string& directory, const std::string& leaf) {
  if (directory.empty()) return leaf;
  const char last = directory.back();
  if (last == '/' || last == '\\') return directory + leaf;
  return directory + platform::separator() + leaf;
}

/// Directory part of a path ("" when there is no separator, "/" for a root
/// child), the equivalent of NSString.deletingLastPathComponent for the forms
/// the library produces.
std::string directoryOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return std::string();
  if (slash == 0) return path.substr(0, 1);
  return path.substr(0, slash);
}

std::string fileNameOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

/// Lower-case extension without the dot ("" for a hidden file or no
/// extension), matching NSString.pathExtension.lowercased().
std::string extensionOf(const std::string& path) {
  const std::string name = fileNameOf(path);
  const std::size_t dot = name.rfind('.');
  if (dot == std::string::npos || dot == 0 || dot + 1 >= name.size()) {
    return std::string();
  }
  std::string extension = name.substr(dot + 1);
  for (char& c : extension) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return extension;
}

bool readFileBytes(const std::string& path, std::string* out) {
  std::error_code typeError;
  if (!fs::is_regular_file(path, typeError) || typeError) return false;
  std::ifstream in(path, std::ios::binary);
  if (!in) return false;
  std::string bytes((std::istreambuf_iterator<char>(in)),
                    std::istreambuf_iterator<char>());
  if (in.bad()) return false;
  *out = std::move(bytes);
  return true;
}

/// Atomic write (Swift `Data.write(options:.atomic)`): write a sibling temp
/// file, then rename it over the destination. On Windows a rename cannot
/// always replace an existing file, hence the remove+rename retry.
bool writeFileBytesAtomic(const std::string& path, const std::string& bytes,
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

bool writeTextFileAtomic(const std::string& path, const std::string& text,
                         std::string* error) {
  return writeFileBytesAtomic(path, text, error);
}

bool isSpace(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

/// Swift `trimmingCharacters(in: .whitespacesAndNewlines).isEmpty` for the
/// ASCII subset (embedded lyrics were already trimmed by the metadata parsers).
bool isBlank(const std::string& text) {
  for (char c : text) {
    if (!isSpace(c)) return false;
  }
  return true;
}

std::string base64Encode(const std::string& bytes) {
  static const char kAlphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((bytes.size() + 2) / 3) * 4);
  std::size_t i = 0;
  while (i + 3 <= bytes.size()) {
    const uint32_t chunk = (static_cast<uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
                           (static_cast<uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8) |
                           static_cast<uint32_t>(static_cast<unsigned char>(bytes[i + 2]));
    out.push_back(kAlphabet[(chunk >> 18) & 0x3f]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3f]);
    out.push_back(kAlphabet[(chunk >> 6) & 0x3f]);
    out.push_back(kAlphabet[chunk & 0x3f]);
    i += 3;
  }
  const std::size_t remaining = bytes.size() - i;
  if (remaining == 1) {
    const uint32_t chunk = static_cast<uint32_t>(static_cast<unsigned char>(bytes[i])) << 16;
    out.push_back(kAlphabet[(chunk >> 18) & 0x3f]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3f]);
    out.push_back('=');
    out.push_back('=');
  } else if (remaining == 2) {
    const uint32_t chunk = (static_cast<uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
                           (static_cast<uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8);
    out.push_back(kAlphabet[(chunk >> 18) & 0x3f]);
    out.push_back(kAlphabet[(chunk >> 12) & 0x3f]);
    out.push_back(kAlphabet[(chunk >> 6) & 0x3f]);
    out.push_back('=');
  }
  return out;
}

Json failureObject(const std::string& message) {
  Json reply = Json::object();
  reply.set("success", Json::boolean(false));
  reply.set("error", Json::string(message));
  return reply;
}

Json failureReply() {
  Json reply = Json::object();
  reply.set("success", Json::boolean(false));
  return reply;
}

std::string trackFilePath(Library& library, int64_t trackId) {
  const Json row = library.getTrack(trackId);
  if (!row.isObject()) return std::string();
  return row.getString("file_path");
}

}  // namespace

// ── cover art ──────────────────────────────────────────────────────────────

std::string writeEmbeddedCover(const std::string& artworkBytes,
                               const std::string& audioPath) {
  if (audioPath.empty()) return std::string();
  const std::string coverDirectory = joinPath(directoryOf(audioPath), ".covers");
  std::error_code directoryError;
  if (!fs::exists(coverDirectory, directoryError)) {
    // A creation failure is not fatal here: the write below is the authority
    // (the Swift code used `try? createDirectory` for the same reason).
    fs::create_directories(coverDirectory, directoryError);
  }
  const std::string coverPath = joinPath(coverDirectory, "cover.jpg");

  // Reuse only when byte-identical. "Exists -> return" pinned the first
  // artwork written for a directory, so a re-import could never refresh it.
  std::string existing;
  if (readFileBytes(coverPath, &existing)) {
    if (existing == artworkBytes) return coverPath;
  } else {
    std::error_code existsError;
    if (fs::exists(coverPath, existsError)) {
      // Present but unreadable (e.g. a directory or a corrupt file): treat it
      // as different and let the atomic write replace it.
      log::line("media", "existing cover unreadable, rewriting: " + coverPath);
    }
  }

  std::string writeError;
  if (!writeFileBytesAtomic(coverPath, artworkBytes, &writeError)) {
    log::line("media", "cover write failed: " + coverPath + " error=" + writeError);
    return std::string();
  }
  return coverPath;
}

std::string coverDataUrl(const std::string& coverPath) {
  std::string bytes;
  if (!readFileBytes(coverPath, &bytes)) return std::string();
  const std::string extension = extensionOf(coverPath);
  const char* mime = extension == "png"    ? "image/png"
                     : extension == "webp" ? "image/webp"
                                           : "image/jpeg";
  return std::string("data:") + mime + ";base64," + base64Encode(bytes);
}

// ── reset from file ────────────────────────────────────────────────────────

Json resetTrackFromFile(Library& library, const paths::LibraryPolicy& policy,
                        int64_t trackId) {
  if (trackId <= 0) return failureObject("track not found");
  const std::string audioPath = trackFilePath(library, trackId);
  // A row whose file_path is missing, empty or outside the library is not
  // data the host may re-read (FPBridge+Tracks.swift:86-92).
  if (audioPath.empty() || !policy.isPathInLibrary(audioPath)) {
    return failureObject("track not found");
  }

  meta::TrackMeta value;
  std::string extractError;
  if (!meta::extract(audioPath, &value, &extractError)) {
    return failureObject("unreadable audio file");
  }

  // Embedded tags replace whatever a plugin fetch or an earlier edit left
  // behind. Empty string / negative integers mean "no tag" (meta.hpp), and the
  // DB defaults are the "Unknown ..." strings.
  const std::string metaSource =
      value.metaSource.empty() ? "filename" : value.metaSource;
  Json update = Json::object();
  update.set("id", Json::integer(trackId));
  update.set("title", Json::string(value.title));
  update.set("artist",
             Json::string(value.artist.empty() ? "Unknown Artist" : value.artist));
  update.set("album",
             Json::string(value.album.empty() ? "Unknown Album" : value.album));
  update.set("genre", value.genre.empty() ? Json() : Json::string(value.genre));
  update.set("year", value.year > 0 ? Json::integer(value.year) : Json());
  update.set("track_number",
             value.trackNumber > 0 ? Json::integer(value.trackNumber) : Json());
  update.set("disc_number",
             value.discNumber > 0 ? Json::integer(value.discNumber) : Json());
  update.set("meta_source", Json::string(metaSource));
  // Re-reading the file is the user asking for the file's tags; it is the one
  // write allowed to replace user-edited descriptive fields.
  library.updateTrack(update, /*bypassUserProtection=*/true);

  // Cover: a landed write becomes the "file" baseline; a file without artwork
  // (or a failed write) CLEARS the stored cover, because the baseline is now
  // "no cover" and an online cover recorded earlier must not survive.
  std::string coverSource;
  std::string coverPath;
  if (!value.artwork.bytes.empty()) {
    coverPath = writeEmbeddedCover(value.artwork.bytes, audioPath);
  }
  if (!coverPath.empty()) {
    library.setTrackCover(trackId, Json::string(coverPath), Json::string("file"));
    coverSource = "file";
  } else {
    library.setTrackCover(trackId, Json(), Json());
  }

  // Lyrics: a sidecar .lrc next to the audio is a file baseline of its own and
  // wins; otherwise embedded lyrics go into the host's <stem>.<id>.lrc slot;
  // otherwise drop the reference AND the stale slot an online backend wrote, so
  // the next fetch (or a later import) starts from a clean baseline.
  std::string lyricsSource;
  const std::string sidecar = meta::findSidecarLrc(audioPath);
  if (!sidecar.empty()) {
    library.setTrackLrc(trackId, Json::string(sidecar), Json::string("sidecar"));
    lyricsSource = "sidecar";
  } else if (!isBlank(value.lyrics)) {
    const std::string destination = policy.autoLrcPath(audioPath, trackId);
    std::string writeError;
    if (policy.isPathInLibrary(destination) &&
        writeTextFileAtomic(destination, value.lyrics, &writeError)) {
      library.setTrackLrc(trackId, Json::string(destination), Json::string("file"));
      lyricsSource = "file";
    }
  } else {
    const std::string stale = policy.autoLrcPath(audioPath, trackId);
    if (policy.isPathInLibrary(stale)) {
      std::error_code removeError;
      fs::remove(stale, removeError);
    }
    library.setTrackLrc(trackId, Json(), Json());
  }

  Json reply = Json::object();
  reply.set("success", Json::boolean(true));
  reply.set("meta_source", Json::string(metaSource));
  reply.set("cover_source", coverSource.empty() ? Json() : Json::string(coverSource));
  reply.set("lyrics_source",
            lyricsSource.empty() ? Json() : Json::string(lyricsSource));
  return reply;
}

// ── lyrics files ───────────────────────────────────────────────────────────

Json saveLrcContent(Library& library, const paths::LibraryPolicy& policy,
                    int64_t trackId, const std::string& content) {
  if (content.empty()) return failureReply();
  if (trackId <= 0) return failureReply();
  const std::string audioPath = trackFilePath(library, trackId);
  if (audioPath.empty()) return failureReply();
  const std::string target = policy.autoLrcPath(audioPath, trackId);
  if (!policy.isPathInLibrary(target)) return failureReply();
  std::string writeError;
  if (!writeTextFileAtomic(target, content, &writeError)) {
    log::line("media", "lyrics write failed: " + target + " error=" + writeError);
    return failureReply();
  }
  // Every caller of saveLrcContent is a plugin/online backend (the registry's
  // fetchLyrics and the plugin API), so the file it writes is recorded as such;
  // the file-embedded baseline stays visible as the earlier source.
  if (!library.setTrackLrc(trackId, Json::string(target), Json::string("plugin"))) {
    return failureReply();
  }
  Json reply = Json::object();
  reply.set("success", Json::boolean(true));
  reply.set("lrcPath", Json::string(target));
  return reply;
}

bool setLrcPath(Library& library, const paths::LibraryPolicy& policy,
                int64_t trackId, const std::string& lrcPath) {
  if (!policy.isPathInLibrary(lrcPath)) return false;
  return library.setTrackLrc(trackId, Json::string(lrcPath), Json::string("sidecar"));
}

bool removeLrc(Library& library, int64_t trackId) {
  return library.clearTrackLrc(trackId);
}

}  // namespace media
}  // namespace fp
