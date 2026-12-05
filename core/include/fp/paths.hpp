// FreePlayer core — portable path policy.
//
// C++ successor of the Swift shell's security-relevant path code:
//   shell/Sources/Core/Paths.swift                  — audio allowlist, the
//                                                     <trackId>.lrc slot and
//                                                     isPathInLibrary (the
//                                                     link/reparse containment
//                                                     policy);
//   shell/Sources/UI/SchemeHandler.swift:99-115     — the same
//                                                     "standardize, then pin
//                                                     inside a root" check used
//                                                     for app:// assets;
//   shell/Sources/Platform/macOS/PluginFS.swift     — plugin-directory
//                                                     containment;
//   shell/Sources/Bridge/ImportPipeline.swift       — portable destination
//                                                     names for copied files.
//
// Design constraints (docs/multi-platform-shell-plan.md, decision D6 and
// §11 "Windows semantics as injectable pure functions"):
//
//  * The core has no platform headers and does not call the filesystem. The
//    Windows rules (backslash separators, drive letters, case-insensitive
//    comparison, reserved device names, trailing dots/spaces, UNC roots) are
//    data (`Style`) plus pure functions, so they are unit-tested on macOS
//    before the Windows host exists.
//  * Containment is never a bare string prefix. isPathInLibrary() normalises
//    lexically, then resolves every link/reparse-point component through the
//    injected Canonicalizer and re-checks the *resolved* path against the
//    *resolved* root. The only prefix comparison lives in isLexicallyInside(),
//    after both operands went through normalize() (component-boundary and
//    casing aware).
//  * The core stays DB-free. The `imported_symlinks` trust table is queried by
//    the Library owner and injected as recordedSymlinkTarget.
//
// Stored paths (D6, shared library on an external drive) are relative to the
// library root with '/' separators; toStoredRelative()/fromStoredRelative()
// are the only place that translation belongs.

#pragma once

#include <cstdint>
#include <functional>
#include <string>

namespace fp {
namespace paths {

/// Platform path grammar.
///
/// Posix:   '/' is the only separator; comparison is case-sensitive.
/// Windows: '/' and '\\' are accepted on input and '\\' is produced; drive
///          letters and UNC roots are understood; comparison folds case
///          (Windows volumes are case-insensitive by default).
enum class Style { Posix, Windows };

/// Pure-policy settings shared by the helpers below. LibraryPolicy embeds the
/// style and adds the injected filesystem hooks; this type exists so callers
/// that only normalise names or convert paths need no <functional>/filesystem
/// dependency.
struct Policy {
  Style style = Style::Posix;
};

/// Lexically normalise `path`, without touching the filesystem:
///
///  * collapses "." components and duplicate separators;
///  * collapses ".." where it can: absolute paths are clamped at the root
///    ("/a/../../b" -> "/b"), a leading ".." of a relative path is kept
///    ("a/../../b" -> "../b");
///  * converts separators to the style's separator ('/' for Posix, '\\' for
///    Windows; Windows accepts both on input);
///  * keeps exactly one leading separator for absolute paths — for Windows
///    that is the drive root ("C:\\") or the UNC root ("\\\\server\\share");
///  * drops a trailing separator unless the result is a root;
///  * upper-cases a Windows drive letter. With `foldCase`, lower-cases the
///    rest of the path (Windows) or the whole path (Posix) so the result can
///    be compared case-insensitively; without it the original spelling — and
///    therefore the case stored in the database — is preserved.
///
/// The normal form of "", "." and a relative path that collapses to "." is
/// the empty string. Windows device/extended-length prefixes ("\\\\.\\",
/// "\\\\?\\") and drive-relative inputs ("C:foo", no separator after the
/// colon) are outside the contract; they are handled without crashing but the
/// host must strip device prefixes before calling.
std::string normalize(const std::string& path, Style style, bool foldCase = false);

/// True when the lexical normal form of `path` is `root` itself or a
/// descendant of it, separated by a component boundary ("/libx" is NOT inside
/// "/lib"). Comparison follows the style (Windows folds case). An empty root
/// encloses nothing — an unconfigured library can never match — and an empty
/// path is never inside a non-empty root.
///
/// This is a first gate only: it cannot see symlinks, junctions or reparse
/// points. Security decisions must use LibraryPolicy::isPathInLibrary().
bool isLexicallyInside(const std::string& root, const std::string& path, Style style);

/// Make one file/directory name safe on every supported OS, so a library
/// shared across platforms (D6: external drive, macOS <-> Windows) can
/// actually be created everywhere:
///
///  * replaces '<' '>' ':' '"' '/' '\\' '|' '?' '*' and control bytes
///    (< 0x20, 0x7F) with '_';
///  * trims trailing dots and spaces (Windows cannot create them);
///  * prefixes '_' to reserved device names — CON, PRN, AUX, NUL, COM1-9,
///    LPT1-9, case-insensitive, also when followed by an extension (so
///    "NUL.txt" -> "_NUL.txt");
///  * falls back to "unknown" when nothing is left (empty, only dots/spaces);
///  * caps the result at 255 UTF-8 bytes, never splitting a UTF-8 sequence.
///
/// The portable superset is applied for both styles: a name produced on
/// macOS must be creatable on Windows. `style` is accepted for API symmetry
/// and future per-OS extensions; it does not change the result today.
std::string sanitizeName(const std::string& name, Style style = Style::Posix);

/// Sanitise a relative path ("Artist/Album") component by component with
/// sanitizeName(). Both '/' and '\\' are accepted as separators; empty and "."
/// components are dropped, a ".." component becomes "unknown" (it can never
/// escape), components are joined with the style separator, and the whole
/// result is capped at 240 UTF-16 code units (the D6 cap; ASCII counts one
/// each) by truncating the final component. An empty result — including the
/// empty input — becomes "unknown", so an empty tag cannot produce an empty
/// path component.
std::string sanitizeRelativePath(const std::string& relative,
                                 Style style = Style::Posix);

/// Resolves every link/reparse-point component and returns an absolute,
/// normalised path. Must not throw.
///
/// Hosts inject the platform implementation:
///   POSIX/macOS: paths::canonicalizePosix() (realpath(3)).
///   Windows:     GetFinalPathNameByHandleW with FILE_NAME_NORMALIZED, then
///                strip the "\\\\?\\" prefix and hand the result to
///                normalize(path, Style::Windows). Junctions and reparse
///                points must resolve to their final target.
using Canonicalizer = std::string (*)(const std::string& path);

/// realpath(3)-based canonicalizer for POSIX hosts. When the full path does
/// not exist yet, the longest existing prefix is resolved and the missing tail
/// is appended in normalised form, so the policy stays usable for write paths
/// (album directories, the auto-.lrc slot). On Windows builds this returns
/// normalize(path, Style::Posix) and the Win32 host must inject its own
/// GetFinalPathNameByHandleW implementation instead.
std::string canonicalizePosix(const std::string& path);

/// Filesystem-aware containment policy — the equivalent of Swift's
/// Paths.isPathInLibrary(), without the DB dependency. `libraryRoot` must be
/// absolute. The rules, in order:
///
///  1. accept the library root itself and every path whose FINAL target is in
///     the resolved root (or in the configured root). The configured root may
///     itself be a symlink, and a candidate may be spelled under either the
///     configured or the resolved form;
///  2. every link/reparse-point component is resolved through the injected
///     Canonicalizer before the decision is made: a candidate that looks
///     inside the library but resolves outside is rejected, and containment is
///     a component-boundary check after normalisation, never a raw string
///     prefix;
///  3. the otherwise-rejected case that stays allowed is an import-created
///     symlink whose CURRENT on-disk target equals the target recorded in
///     `imported_symlinks` — a re-pointed/tampered link resolves differently
///     and is rejected. The candidate must be in the library namespace for
///     this exception.
///
/// Because the final target is the authority, a candidate *spelled* outside
/// the library but resolving into it is accepted: it can only reach library
/// files, which are already readable through their library path. Swift's
/// lexical pre-gate rejected that (harmless) case; the canonicalisation-first
/// rule is required for the Windows host.
///
/// `canonicalize == nullptr` disables link resolution and degrades the policy
/// to lexical normalisation (used on platforms without links and by tests).
/// `recordedSymlinkTarget` is called with the normalised candidate path and
/// returns the recorded target or an empty string when the path is not a
/// recorded symlink; the Library owner supplies it (this module stays
/// DB-free). A canonicalizer that returns an empty string means "could not
/// resolve"; the lexical normal form is used then, matching the
/// non-existent-tail behaviour.
struct LibraryPolicy {
  std::string libraryRoot;  // absolute, normalised (normalize() is applied)
  Style style = Style::Posix;
  Canonicalizer canonicalize = nullptr;  // nullptr -> lexical normalise
  std::function<std::string(const std::string&)> recordedSymlinkTarget;

  bool isPathInLibrary(const std::string& path) const;

  /// True for the extensions the <audio> element can start on the supported
  /// macOS/iOS/Windows runtimes (S3b/Q9): mp3 flac m4a mp4 aac wav aif aiff m4b
  /// ogg oga opus — exactly the 12 entries of Paths.audioExtensions (the Swift
  /// doc comment's "13" counted wma, which the set deliberately excludes:
  /// canPlayType() returns "" and there is no native fallback). Case-insensitive;
  /// a hidden file such as ".hidden.mp3" still counts, a trailing dot does not.
  bool isAudioFile(const std::string& path) const;

  /// "<dir>/<clean stem>.<trackId>.lrc" — the slot where the host writes
  /// lyrics it obtained for a track. The stem is the audio file name without
  /// its extension, cleaned with Metadata.cleanAudioStem's downloader-suffix
  /// rule (strip a trailing "_" + 1-4 ASCII letters: "Song_EM.flac" ->
  /// "Song"). A local copy of that rule lives in src/paths/library_policy.cpp
  /// because Metadata is a separate porting track; callers pass the raw path.
  std::string autoLrcPath(const std::string& audioPath, int64_t trackId) const;
};

/// Absolute path -> the form stored in tracks.db (D6): relative to the library
/// root, '/' separated, original case preserved. Returns the empty string when
/// `absolute` is not lexically inside `libraryRoot` (including when the root
/// itself is given, since a track is never the root).
std::string toStoredRelative(const std::string& libraryRoot,
                             const std::string& absolute, Style style);

/// Stored relative path (as written by toStoredRelative()) -> absolute path for
/// the host. Returns the empty string for an absolute `stored` value (the DB
/// contract is relative-only) and for any ".." component that would escape the
/// library, so a tampered tracks.db cannot rebase reads outside the library.
/// An empty `stored` value maps to the library root itself.
std::string fromStoredRelative(const std::string& libraryRoot,
                               const std::string& stored, Style style);

}  // namespace paths
}  // namespace fp
