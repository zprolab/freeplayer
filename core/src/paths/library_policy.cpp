// FreePlayer core — filesystem-aware library containment policy.
//
// Port of Paths.isPathInLibrary() from shell/Sources/Core/Paths.swift plus the
// audio allowlist and the auto-.lrc slot. The DB is not available here, so the
// two host-owned pieces are injected:
//   * Canonicalizer         — realpath(3) on POSIX, GetFinalPathNameByHandleW
//                             on Windows (link/junction/reparse resolution);
//   * recordedSymlinkTarget — the Library owner's imported_symlinks lookup.

#include "fp/paths.hpp"

#include <cstddef>
#include <string>

namespace fp {
namespace paths {
namespace {

char separatorFor(Style style) {
  return style == Style::Windows ? '\\' : '/';
}

bool isAsciiAlpha(char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

char asciiLower(char c) {
  return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

// Canonicalize one already-normalised path. A null canonicalizer (or one that
// reports failure with an empty string) leaves the path lexical, matching the
// documented "non-existent tail stays as written" behaviour.
std::string resolve(const LibraryPolicy& policy, const std::string& normalized) {
  if (policy.canonicalize == nullptr) return normalized;
  const std::string resolved = policy.canonicalize(normalized);
  if (resolved.empty()) return normalized;
  return normalize(resolved, policy.style);
}

// Case-folded comparison of two normal forms (Windows only; POSIX keeps case).
bool samePath(const std::string& lhs, const std::string& rhs, Style style) {
  if (style != Style::Windows) return lhs == rhs;
  return normalize(lhs, style, true) == normalize(rhs, style, true);
}

// Last path component ("song.mp3"), style aware.
std::string fileName(const std::string& path, Style style) {
  const std::size_t slash =
      path.find_last_of(style == Style::Windows ? "/\\" : "/");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

// Metadata.cleanAudioStem() equivalent: strip a trailing "_" + 1-4 ASCII
// letters ("Artist - Title_EM" -> "Artist - Title"). Swift's regex is
// "_[A-Za-z]{1,4}$", i.e. the maximal run of trailing ASCII letters must be
// 1-4 long and preceded by '_'; a longer run does not match at all.
std::string cleanAudioStem(const std::string& stem) {
  std::size_t letters = 0;
  while (letters < stem.size() && isAsciiAlpha(stem[stem.size() - 1 - letters])) {
    ++letters;
  }
  if (letters < 1 || letters > 4) return stem;
  const std::size_t underscore = stem.size() - letters - 1;
  if (stem.size() <= letters || stem[underscore] != '_') return stem;
  return stem.substr(0, underscore);
}

}  // namespace

bool LibraryPolicy::isPathInLibrary(const std::string& path) const {
  if (libraryRoot.empty() || path.empty()) return false;

  const std::string libNorm = normalize(libraryRoot, style);
  if (libNorm.empty()) return false;
  const std::string pathNorm = normalize(path, style);
  if (pathNorm.empty()) return false;

  const std::string libResolved = resolve(*this, libNorm);
  const std::string resolvedPath = resolve(*this, pathNorm);
  if (resolvedPath.empty()) return false;

  // Rules 1+2: canonicalised containment is the authority. The configured root
  // may itself be a symlink, so accept against the resolved root too; a
  // candidate may also be spelled under the resolved root rather than under the
  // configured spelling. Judging the FINAL target (not the candidate spelling)
  // is what makes this safe on Windows, where junctions/reparse points and
  // case-insensitive volumes make a prefix test meaningless.
  if (isLexicallyInside(libResolved, resolvedPath, style)) return true;
  if (isLexicallyInside(libNorm, resolvedPath, style)) return true;

  // Rule 3: an import-created symlink is trusted only when its CURRENT target
  // still equals the target recorded in imported_symlinks; a re-pointed link
  // resolves elsewhere and stays rejected. Only a candidate that is itself in
  // the library namespace and actually resolves somewhere else can be a link
  // worth consulting the record for (pathNorm == resolvedPath means there is no
  // link to trust).
  const bool inLibraryNamespace = isLexicallyInside(libNorm, pathNorm, style) ||
                                  isLexicallyInside(libResolved, pathNorm, style);
  if (inLibraryNamespace && !samePath(pathNorm, resolvedPath, style) &&
      recordedSymlinkTarget) {
    const std::string recorded = recordedSymlinkTarget(pathNorm);
    if (!recorded.empty()) {
      const std::string recordedNorm = normalize(recorded, style);
      if (!recordedNorm.empty() && samePath(recordedNorm, resolvedPath, style)) {
        return true;
      }
    }
  }
  return false;
}

bool LibraryPolicy::isAudioFile(const std::string& path) const {
  // Extensions WebKit can actually decode on the supported macOS/iOS/Windows
  // runtimes (S3b/Q9). WMA/APE/WavPack/TAK/DTS/AC3/AMR are intentionally
  // absent: canPlayType() returns "" and there is no native fallback, so
  // accepting them only produced tracks that could never play. Keep this list
  // aligned with what the <audio> element can start, not with what a tag
  // parser can read.
  static const char* const kExtensions[] = {
      "mp3", "flac", "m4a", "mp4", "aac", "wav",
      "aif", "aiff", "m4b", "ogg", "oga", "opus",
  };

  const std::string base = fileName(path, style);
  const std::size_t dot = base.rfind('.');
  // A leading dot is a hidden file, not an extension (Foundation's
  // pathExtension does the same); a trailing dot has an empty extension.
  if (dot == std::string::npos || dot == 0 || dot + 1 >= base.size()) return false;

  std::string extension = base.substr(dot + 1);
  for (char& c : extension) c = asciiLower(c);
  for (const char* candidate : kExtensions) {
    if (extension == candidate) return true;
  }
  return false;
}

std::string LibraryPolicy::autoLrcPath(const std::string& audioPath,
                                       int64_t trackId) const {
  const char separator = separatorFor(style);
  const std::size_t slash =
      audioPath.find_last_of(style == Style::Windows ? "/\\" : "/");

  std::string directory;
  std::string base;
  if (slash == std::string::npos) {
    base = audioPath;
  } else if (slash == 0) {
    directory.assign(1, audioPath[0]);  // "/song.mp3" -> directory is the root
    base = audioPath.substr(1);
  } else {
    directory = audioPath.substr(0, slash);
    base = audioPath.substr(slash + 1);
  }

  // Drop the file extension (a leading dot is part of a hidden file's name and
  // a trailing dot is not an extension, exactly like NSString.pathExtension /
  // deletingPathExtension: "song." keeps its dot, ".hidden" keeps its dot).
  const std::size_t dot = base.rfind('.');
  const bool hasExtension = dot != std::string::npos && dot != 0 && dot + 1 < base.size();
  std::string stem = hasExtension ? base.substr(0, dot) : base;
  stem = cleanAudioStem(stem);

  const std::string name = stem + "." + std::to_string(trackId) + ".lrc";
  if (slash == std::string::npos) return name;
  if (directory.size() == 1) return directory + name;  // root directory
  return directory + separator + name;
}

std::string toStoredRelative(const std::string& libraryRoot,
                             const std::string& absolute, Style style) {
  const std::string rootNorm = normalize(libraryRoot, style);
  const std::string absoluteNorm = normalize(absolute, style);
  if (rootNorm.empty() || absoluteNorm.empty()) return std::string();
  if (!isLexicallyInside(rootNorm, absoluteNorm, style)) return std::string();
  if (rootNorm == absoluteNorm) return std::string();  // the root itself

  // isLexicallyInside() already proved the component boundary. A root normal
  // form ends with a separator only when it is a filesystem root ("/",
  // "C:\\"); otherwise the separator is between root and relative part.
  std::size_t offset = rootNorm.size();
  if (rootNorm.back() != separatorFor(style)) ++offset;
  if (offset >= absoluteNorm.size()) return std::string();

  std::string relative = absoluteNorm.substr(offset);
  // D6: tracks.db always stores '/' separators, whichever OS wrote it.
  for (char& c : relative) {
    if (c == '\\') c = '/';
  }
  return relative;
}

std::string fromStoredRelative(const std::string& libraryRoot,
                               const std::string& stored, Style style) {
  const std::string rootNorm = normalize(libraryRoot, style);
  if (rootNorm.empty()) return std::string();

  // The DB contract is relative-only; an absolute value (POSIX "/x", Windows
  // "C:..." or a root/UNC form) is a tampered or un-migrated row, not a path
  // to rebase.
  if (!stored.empty()) {
    const bool leadingSeparator = stored[0] == '/' || stored[0] == '\\';
    const bool drivePrefix = style == Style::Windows && stored.size() >= 2 &&
                             isAsciiAlpha(stored[0]) && stored[1] == ':';
    if (leadingSeparator || drivePrefix) return std::string();
  }
  if (stored.empty()) return rootNorm;

  const std::string joined =
      rootNorm.back() == separatorFor(style) ? rootNorm + stored
                                             : rootNorm + separatorFor(style) + stored;
  const std::string absolute = normalize(joined, style);
  // A ".." component that would escape the root normalises outside it and is
  // rejected here instead of being handed to the filesystem.
  if (!isLexicallyInside(rootNorm, absolute, style)) return std::string();
  return absolute;
}

}  // namespace paths
}  // namespace fp
