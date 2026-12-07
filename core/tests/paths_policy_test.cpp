// Tests for fp::paths::LibraryPolicy — the port of Paths.isPathInLibrary().
//
// These use real temporary directories and real symlinks (POSIX host), so the
// containment policy is proved end to end: a symlink that resolves outside the
// library is rejected, a configured library root that is itself a symlink does
// not break reads, and the imported_symlinks trust rule accepts only a link
// whose current target still matches its recorded target.

#include <cstddef>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>

#include "fp/paths.hpp"
#include "test_util.hpp"

namespace {

namespace fs = std::filesystem;

using fp::paths::LibraryPolicy;
using fp::paths::Style;

std::string join(const std::string& base, const std::string& relative) {
  fs::path joined = fs::path(base) / relative;
  joined.make_preferred();
  return joined.string();
}

/// "C:\..." / "\\\\server\share" are the Windows grammar, everything else the
/// POSIX one. The policy takes the grammar explicitly, so a test that lives in
/// a temp directory on either host must use the host's spelling.
Style styleForPath(const std::string& path) {
  if (path.size() >= 2 && path[1] == ':') return Style::Windows;
  if (path.size() >= 2 && path[0] == '\\' && path[1] == '\\') return Style::Windows;
  return Style::Posix;
}

void touch(const std::string& path) {
  std::ofstream out(path, std::ios::binary);
  out << "audio-bytes";
  out.close();
  if (!out) fptest::failAt(__FILE__, __LINE__, "could not create " + path);
}

void symlink(const std::string& target, const std::string& linkPath) {
  std::error_code ec;
  fs::create_symlink(target, linkPath, ec);
  if (ec) fptest::failAt(__FILE__, __LINE__,
                         "create_symlink(" + target + " -> " + linkPath +
                             ") failed: " + ec.message());
}

void removePath(const std::string& path) {
  std::error_code ec;
  fs::remove(path, ec);
  if (ec) fptest::failAt(__FILE__, __LINE__, "remove failed: " + ec.message());
}

/// RAII temporary directory; fptest::removeDir() removes symlinks, not their
/// targets, so cleaning up never touches the outside fixture directories.
struct TempDir {
  std::string path;
  explicit TempDir(const std::string& tag) : path(fptest::tempDir(tag)) {}
  ~TempDir() { fptest::removeDir(path); }
  TempDir(const TempDir&) = delete;
  TempDir& operator=(const TempDir&) = delete;
};

// Simulated GetFinalPathNameByHandleW for the Windows-style tests: a
// "junction" that re-points one library entry outside the library. The
// injectable Canonicalizer is exactly how the Win32 host will supply the real
// implementation, so the Windows containment rules are testable on macOS.
std::string fakeWindowsCanonicalizer(const std::string& path) {
  if (path == R"(C:\Music\Artist\link.mp3)") return R"(C:\Outside\evil.mp3)";
  return path;
}

LibraryPolicy makePolicy(const std::string& root, bool useCanonicalizer = true) {
  LibraryPolicy policy;
  policy.libraryRoot = root;
  policy.style = styleForPath(root);
  policy.canonicalize =
      useCanonicalizer ? &fp::paths::canonicalizePosix : nullptr;
  return policy;
}

}  // namespace

FP_TEST(paths_audio_extension_allowlist) {
  LibraryPolicy policy;
  for (const char* extension :
       {"mp3", "flac", "m4a", "mp4", "aac", "wav", "aif", "aiff", "m4b",
        "ogg", "oga", "opus"}) {
    FP_CHECK(policy.isAudioFile(std::string("/music/song.") + extension));
  }
}

FP_TEST(paths_audio_extension_rejections) {
  LibraryPolicy policy;
  // Formats a tag parser may read but WebKit cannot start (S3b/Q9) must stay
  // out of the import pipeline and the media:// handler.
  for (const char* extension :
       {"wma", "ape", "wv", "tak", "dts", "ac3", "amr", "txt", "pdf", "jpg",
        "mkv", "zip", "png", "lrc"}) {
    FP_CHECK(!policy.isAudioFile(std::string("/music/song.") + extension));
  }
  FP_CHECK(!policy.isAudioFile(""));
  FP_CHECK(!policy.isAudioFile("/music/song"));
  FP_CHECK(!policy.isAudioFile("/music/song."));
  FP_CHECK(!policy.isAudioFile("/music/"));
  FP_CHECK(!policy.isAudioFile("."));
  FP_CHECK(!policy.isAudioFile(".."));
  FP_CHECK(!policy.isAudioFile("/music.mp3/"));  // directory, not a file
}

FP_TEST(paths_audio_extension_case_and_hidden) {
  LibraryPolicy policy;
  FP_CHECK(policy.isAudioFile("/music/song.MP3"));
  FP_CHECK(policy.isAudioFile("/music/song.Flac"));
  FP_CHECK(policy.isAudioFile("/music/.hidden.mp3"));  // leading dot is a name
  FP_CHECK(!policy.isAudioFile("/music/.hidden"));     // hidden file, no extension
  FP_CHECK(!policy.isAudioFile("/music/song.mp3.bak"));
}

FP_TEST(paths_audio_extension_windows_style) {
  LibraryPolicy policy;
  policy.style = Style::Windows;
  FP_CHECK(policy.isAudioFile(R"(C:\Music\Artist\song.FLAC)"));
  FP_CHECK(policy.isAudioFile("C:/Music/song.ogg"));
  FP_CHECK(!policy.isAudioFile(R"(C:\Music\song.wma)"));
  FP_CHECK(!policy.isAudioFile(R"(C:\Music\song)"));  // no extension
}

FP_TEST(paths_policy_root_and_inside_file) {
  TempDir library("policy_inside");
  const std::string file = join(library.path, "song.mp3");
  touch(file);
  const LibraryPolicy policy = makePolicy(library.path);

  FP_CHECK(policy.isPathInLibrary(file));
  FP_CHECK(policy.isPathInLibrary(library.path));  // the root itself
  FP_CHECK(policy.isPathInLibrary(library.path + "/"));
  // Non-existent tail: write-path checks (album dirs, .lrc slot) stay usable.
  FP_CHECK(policy.isPathInLibrary(join(library.path, "Artist/Album/new.mp3")));
}

FP_TEST(paths_policy_outside_and_traversal_rejected) {
  TempDir library("policy_outside_lib");
  const LibraryPolicy policy = makePolicy(library.path);

  FP_CHECK(!policy.isPathInLibrary("/etc/passwd"));
  FP_CHECK(!policy.isPathInLibrary(join(library.path, "../../etc/passwd")));
  FP_CHECK(!policy.isPathInLibrary(join(library.path, "..")));
  FP_CHECK(!policy.isPathInLibrary("/tmp/evil.mp3"));
  // A sibling whose name shares the prefix must not pass.
  FP_CHECK(!policy.isPathInLibrary(library.path + "x/song.mp3"));
}

FP_TEST(paths_policy_empty_root_rejected) {
  LibraryPolicy policy;
  policy.canonicalize = &fp::paths::canonicalizePosix;
  FP_CHECK(!policy.isPathInLibrary("/anything/at/all.mp3"));
  FP_CHECK(!policy.isPathInLibrary(""));
}

FP_TEST(paths_policy_symlink_escape_rejected) {
  TempDir library("policy_link_lib");
  TempDir outside("policy_link_out");
  const std::string victim = join(outside.path, "secret.flac");
  touch(victim);
  const std::string linkPath = join(library.path, "evil.mp3");
  symlink(victim, linkPath);

  const LibraryPolicy policy = makePolicy(library.path);
  // The path is inside the library lexically, but its target is not.
  FP_CHECK(!policy.isPathInLibrary(linkPath));
  FP_CHECK(!policy.isPathInLibrary(join(library.path, "evil.mp3")));
}

FP_TEST(paths_policy_symlink_inside_accepted) {
  TempDir library("policy_link_inside");
  const std::string real = join(library.path, "real.mp3");
  touch(real);
  const std::string linkPath = join(library.path, "link.mp3");
  symlink(real, linkPath);

  const LibraryPolicy policy = makePolicy(library.path);
  FP_CHECK(policy.isPathInLibrary(linkPath));
  FP_CHECK(policy.isPathInLibrary(real));
}

FP_TEST(paths_policy_parent_symlink_escape_rejected) {
  TempDir library("policy_parent_lib");
  TempDir outside("policy_parent_out");
  touch(join(outside.path, "file.mp3"));
  // A directory inside the library that resolves outside must not be usable.
  symlink(outside.path, join(library.path, "outDir"));

  const LibraryPolicy policy = makePolicy(library.path);
  FP_CHECK(!policy.isPathInLibrary(join(library.path, "outDir/file.mp3")));
}

FP_TEST(paths_policy_library_root_symlink) {
  TempDir real("policy_real_lib");
  TempDir holder("policy_link_holder");
  const std::string realFile = join(real.path, "song.mp3");
  touch(realFile);
  const std::string linkRoot = join(holder.path, "libLink");
  std::error_code ec;
  fs::create_directory_symlink(real.path, linkRoot, ec);
  if (ec) fptest::failAt(__FILE__, __LINE__, "create_directory_symlink: " + ec.message());

  const LibraryPolicy policy = makePolicy(linkRoot);
  // The root itself may be a symlink: accepted through both spellings.
  FP_CHECK(policy.isPathInLibrary(linkRoot));
  FP_CHECK(policy.isPathInLibrary(join(linkRoot, "song.mp3")));
  FP_CHECK(policy.isPathInLibrary(join(real.path, "song.mp3")));  // resolved root
  FP_CHECK(!policy.isPathInLibrary(join(holder.path, "elsewhere.mp3")));
}

FP_TEST(paths_policy_recorded_symlink_trusted) {
  TempDir library("policy_rec_lib");
  TempDir outside("policy_rec_out");
  const std::string outsideFile = join(outside.path, "song.flac");
  touch(outsideFile);
  const std::string linkPath = join(library.path, "link.flac");
  symlink(outsideFile, linkPath);

  const std::string recorded = fp::paths::canonicalizePosix(outsideFile);
  FP_CHECK(!recorded.empty());

  LibraryPolicy policy = makePolicy(library.path);
  FP_CHECK(!policy.isPathInLibrary(linkPath));  // no record yet -> reject

  // The Library owner supplies the imported_symlinks lookup.
  const std::string normalizedLink = fp::paths::normalize(linkPath, policy.style);
  int lookups = 0;
  policy.recordedSymlinkTarget = [&](const std::string& candidate) {
    ++lookups;
    return candidate == normalizedLink ? recorded : std::string();
  };
  FP_CHECK(policy.isPathInLibrary(linkPath));
  FP_CHECK(lookups >= 1);
}

FP_TEST(paths_policy_recorded_symlink_repoint_rejected) {
  TempDir library("policy_repoint_lib");
  TempDir outside("policy_repoint_out");
  const std::string original = join(outside.path, "original.flac");
  const std::string replacement = join(outside.path, "replacement.flac");
  touch(original);
  touch(replacement);
  const std::string linkPath = join(library.path, "link.flac");
  symlink(original, linkPath);

  LibraryPolicy policy = makePolicy(library.path);
  const std::string recorded = fp::paths::canonicalizePosix(original);
  const std::string normalizedLink = fp::paths::normalize(linkPath, policy.style);
  policy.recordedSymlinkTarget = [&](const std::string& candidate) {
    return candidate == normalizedLink ? recorded : std::string();
  };
  FP_CHECK(policy.isPathInLibrary(linkPath));

  // Re-point the symlink behind the record: the current target no longer
  // matches the recorded one, so the containment boundary closes again.
  removePath(linkPath);
  symlink(replacement, linkPath);
  FP_CHECK(!policy.isPathInLibrary(linkPath));
}

FP_TEST(paths_policy_no_canonicalizer_is_lexical_only) {
  TempDir library("policy_lex_lib");
  TempDir outside("policy_lex_out");
  touch(join(outside.path, "file.flac"));
  symlink(join(outside.path, "file.flac"), join(library.path, "evil.flac"));

  const LibraryPolicy lexical = makePolicy(library.path, /*useCanonicalizer=*/false);
  FP_CHECK(lexical.isPathInLibrary(join(library.path, "a/b.mp3")));
  FP_CHECK(!lexical.isPathInLibrary("/etc/passwd"));
  // Documented degradation: without a canonicalizer links cannot be seen, so a
  // host MUST inject one (the Win32 host injects
  // GetFinalPathNameByHandleW; macOS uses canonicalizePosix).
  FP_CHECK(lexical.isPathInLibrary(join(library.path, "evil.flac")));
}

FP_TEST(paths_auto_lrc_path_sits_next_to_audio) {
  LibraryPolicy policy;
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Artist/Album/Song Title.mp3", 42),
              std::string("/lib/Artist/Album/Song Title.42.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song.mp3", 1), std::string("/lib/Song.1.lrc"));
  // Root-level file keeps its leading separator (deletingLastPathComponent -> "/").
  FP_CHECK_EQ(policy.autoLrcPath("/Song.mp3", 3), std::string("/Song.3.lrc"));
  // No directory at all: the slot is relative.
  FP_CHECK_EQ(policy.autoLrcPath("Song.mp3", 4), std::string("Song.4.lrc"));
  // Interior dots belong to the stem; only the extension is removed.
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song.2020.flac", 5),
              std::string("/lib/Song.2020.5.lrc"));
  // Foundation's deletingPathExtension semantics: a trailing dot is not an
  // extension and a leading dot is a hidden name, so both are kept.
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song.", 6), std::string("/lib/Song..6.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/.hidden.mp3", 5),
              std::string("/lib/.hidden.5.lrc"));
  // Degenerate (import never produces it): no directory, no stem.
  FP_CHECK_EQ(policy.autoLrcPath("", 1), std::string(".1.lrc"));
}

FP_TEST(paths_auto_lrc_path_cleans_downloader_suffix) {
  LibraryPolicy policy;
  // Same stem rule as Metadata.cleanAudioStem / findSidecarLrc: strip a
  // trailing "_" + 1-4 ASCII letters.
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_EM.flac", 7),
              std::string("/lib/Song.7.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_XYZ.wav", 8),
              std::string("/lib/Song.8.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_E.mp3", 9), std::string("/lib/Song.9.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_em.mp3", 10),
              std::string("/lib/Song.10.lrc"));
  // 5+ trailing letters do not match the Swift regex, and neither do digits.
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_ABCDE.mp3", 11),
              std::string("/lib/Song_ABCDE.11.lrc"));
  FP_CHECK_EQ(policy.autoLrcPath("/lib/Song_EM1.mp3", 12),
              std::string("/lib/Song_EM1.12.lrc"));
}

FP_TEST(paths_auto_lrc_path_windows_style) {
  LibraryPolicy policy;
  policy.style = Style::Windows;
  FP_CHECK_EQ(policy.autoLrcPath(R"(C:\Music\Artist\Song_EM.flac)", 21),
              std::string(R"(C:\Music\Artist\Song.21.lrc)"));
  // The directory spelling is preserved (Swift appended to the raw directory
  // component too); hosts hand in host-native paths, so this is a backslash
  // path in practice.
  FP_CHECK_EQ(policy.autoLrcPath("C:/Music/Song.mp3", 22),
              std::string("C:/Music\\Song.22.lrc"));
}

FP_TEST(paths_canonicalize_posix_resolves_symlinks) {
  TempDir root("canon");
  const std::string file = join(root.path, "a.mp3");
  touch(file);
  const std::string linkPath = join(root.path, "b.mp3");
  symlink(file, linkPath);

  const std::string resolvedFile = fp::paths::canonicalizePosix(file);
  FP_CHECK(!resolvedFile.empty());
  FP_CHECK_EQ(fp::paths::canonicalizePosix(linkPath), resolvedFile);
  // No trailing separator in the canonical form.
  FP_CHECK_EQ(fp::paths::canonicalizePosix(root.path + "/"),
              fp::paths::canonicalizePosix(root.path));
}

FP_TEST(paths_canonicalize_posix_missing_tail_stays_lexical) {
  TempDir root("canon_missing");
  // The existing prefix (the temp root) may itself be reached through a
  // symlink: macOS keeps temp dirs under /var -> /private/var, and POSIX CI
  // containers sometimes export a symlinked TMPDIR. canonicalize() resolves the
  // longest existing prefix with realpath() and re-appends the lexical tail, so
  // build the expectations from the canonical root. Starting the input from the
  // canonical spelling also keeps the test about the missing-tail rule instead
  // of the host's spelling of its temp directory (Windows CI can report TEMP
  // with different casing or a short name than GetFinalPathNameByHandleW).
  const std::string canonicalRoot = fp::paths::canonicalizePosix(root.path);
  const std::string missing = join(canonicalRoot, "new/deeper/file.mp3");
  fs::path expectedMissing(canonicalRoot);
  expectedMissing /= "new/deeper/file.mp3";
  expectedMissing.make_preferred();
  FP_CHECK_EQ(fp::paths::canonicalizePosix(missing),
              expectedMissing.lexically_normal().string());
  // Nothing exists under a unique name: the lexical normal form is returned.
  const std::string nothing = join(canonicalRoot, "fp-definitely-missing/a/../b");
  fs::path expectedNothing(canonicalRoot);
  expectedNothing /= "fp-definitely-missing/a/../b";
  expectedNothing.make_preferred();
  FP_CHECK_EQ(fp::paths::canonicalizePosix(nothing),
              expectedNothing.lexically_normal().string());
}

FP_TEST(paths_policy_windows_style_with_injected_canonicalizer) {
  LibraryPolicy policy;
  policy.libraryRoot = R"(C:\Music)";
  policy.style = Style::Windows;
  policy.canonicalize = &fakeWindowsCanonicalizer;

  // Containment is case-insensitive and component-boundary aware.
  FP_CHECK(policy.isPathInLibrary(R"(C:\Music\Song.mp3)"));
  FP_CHECK(policy.isPathInLibrary(R"(c:\music\song.MP3)"));
  FP_CHECK(policy.isPathInLibrary(R"(C:\Music)"));
  FP_CHECK(!policy.isPathInLibrary(R"(C:\Music2\Song.mp3)"));
  FP_CHECK(!policy.isPathInLibrary(R"(D:\Music\Song.mp3)"));
  FP_CHECK(!policy.isPathInLibrary(R"(..\..\Windows\evil.mp3)"));
  // The injected canonicalizer sees the junction and rejects the escape.
  FP_CHECK(!policy.isPathInLibrary(R"(C:\Music\Artist\link.mp3)"));

  // Recorded-symlink trust works on the Windows style too, case-insensitively.
  const std::string normalizedLink =
      fp::paths::normalize(R"(C:\Music\Artist\link.mp3)", Style::Windows);
  policy.recordedSymlinkTarget = [normalizedLink](const std::string& candidate) {
    return candidate == normalizedLink ? std::string(R"(C:\Outside\evil.mp3)")
                                       : std::string();
  };
  FP_CHECK(policy.isPathInLibrary(R"(C:\Music\Artist\link.mp3)"));
}

FP_TEST(paths_policy_recorded_lookup_only_for_links) {
  TempDir library("policy_lookup_lib");
  touch(join(library.path, "song.mp3"));
  LibraryPolicy policy = makePolicy(library.path);
  int lookups = 0;
  policy.recordedSymlinkTarget = [&lookups](const std::string&) {
    ++lookups;
    return std::string();
  };
  // No link, so the imported_symlinks table must not be consulted at all.
  FP_CHECK(policy.isPathInLibrary(join(library.path, "song.mp3")));
  FP_CHECK_EQ(lookups, 0);
}

FP_TEST(paths_policy_outside_spelling_resolving_inside_accepted) {
  TempDir library("policy_spell_lib");
  TempDir outside("policy_spell_out");
  const std::string libraryFile = join(library.path, "song.mp3");
  touch(libraryFile);
  const std::string linkPath = join(outside.path, "alias.mp3");
  symlink(libraryFile, linkPath);

  const LibraryPolicy policy = makePolicy(library.path);
  // Documented canonicalisation-first behaviour: the final target is a library
  // file, so the read is allowed even though the candidate spelling is outside
  // the library. Swift's lexical pre-gate rejected this harmless case.
  FP_CHECK(policy.isPathInLibrary(linkPath));
}
