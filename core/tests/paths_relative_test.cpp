// Tests for fp::paths::toStoredRelative / fromStoredRelative — the D6 shared
// library translation between absolute host paths and the relative,
// '/'-separated form stored in tracks.db.

#include <string>

#include "fp/paths.hpp"
#include "test_util.hpp"

namespace {

using fp::paths::fromStoredRelative;
using fp::paths::Style;
using fp::paths::toStoredRelative;

}  // namespace

FP_TEST(paths_relative_posix_to_stored) {
  FP_CHECK_EQ(toStoredRelative("/lib", "/lib/a/b.mp3", Style::Posix),
              std::string("a/b.mp3"));
  FP_CHECK_EQ(toStoredRelative("/lib/", "/lib/a/b.mp3", Style::Posix),
              std::string("a/b.mp3"));
  FP_CHECK_EQ(toStoredRelative("/lib", "/lib/./Artist/../Song.mp3", Style::Posix),
              std::string("Song.mp3"));
  // The root itself is never a track path.
  FP_CHECK_EQ(toStoredRelative("/lib", "/lib", Style::Posix), std::string());
  // Outside, prefix-sharing sibling, and unset root all yield "".
  FP_CHECK_EQ(toStoredRelative("/lib", "/other/a.mp3", Style::Posix), std::string());
  FP_CHECK_EQ(toStoredRelative("/lib", "/libx/a.mp3", Style::Posix), std::string());
  FP_CHECK_EQ(toStoredRelative("/lib", "/lib/../etc/passwd", Style::Posix),
              std::string());
  FP_CHECK_EQ(toStoredRelative("", "/lib/a.mp3", Style::Posix), std::string());
}

FP_TEST(paths_relative_posix_from_stored) {
  FP_CHECK_EQ(fromStoredRelative("/lib", "a/b.mp3", Style::Posix),
              std::string("/lib/a/b.mp3"));
  FP_CHECK_EQ(fromStoredRelative("/lib/", "a/b.mp3", Style::Posix),
              std::string("/lib/a/b.mp3"));
  FP_CHECK_EQ(fromStoredRelative("/lib", "", Style::Posix), std::string("/lib"));
  FP_CHECK_EQ(fromStoredRelative("/lib", "a/./b", Style::Posix),
              std::string("/lib/a/b"));
  FP_CHECK_EQ(fromStoredRelative("/lib", "a/../b", Style::Posix),
              std::string("/lib/b"));
  FP_CHECK_EQ(fromStoredRelative("/lib", "./a", Style::Posix), std::string("/lib/a"));
}

FP_TEST(paths_relative_posix_rejects_escape) {
  // A tampered tracks.db cannot rebase reads outside the library.
  FP_CHECK_EQ(fromStoredRelative("/lib", "../etc/passwd", Style::Posix),
              std::string());
  FP_CHECK_EQ(fromStoredRelative("/lib", "a/../../etc/passwd", Style::Posix),
              std::string());
  FP_CHECK_EQ(fromStoredRelative("/lib", "..", Style::Posix), std::string());
  // Absolute stored values are a migration bug / tampering, never rebased.
  FP_CHECK_EQ(fromStoredRelative("/lib", "/etc/passwd", Style::Posix),
              std::string());
  FP_CHECK_EQ(fromStoredRelative("", "a/b", Style::Posix), std::string());
}

FP_TEST(paths_relative_posix_roundtrip) {
  const std::string root = "/Users/me/My Music";
  const std::string absolute = root + "/Buena Vista Social Club/1997/Chan Chan.mp3";
  const std::string stored = toStoredRelative(root, absolute, Style::Posix);
  FP_CHECK_EQ(stored, std::string("Buena Vista Social Club/1997/Chan Chan.mp3"));
  FP_CHECK_EQ(fromStoredRelative(root, stored, Style::Posix), absolute);
  // Non-ASCII names survive both directions byte for byte.
  const std::string unicode = root + "/\xE5\x91\xA8\xE6\x9D\xB0\xE4\xBC\xA6/\xE4\xB8\x93\xE8\xBE\x91/\xE6\x99\xB4\xE5\xA4\xA9.mp3";
  const std::string unicodeStored = toStoredRelative(root, unicode, Style::Posix);
  FP_CHECK_EQ(fromStoredRelative(root, unicodeStored, Style::Posix), unicode);
}

FP_TEST(paths_relative_posix_root_library) {
  FP_CHECK_EQ(toStoredRelative("/", "/etc/audio/a.mp3", Style::Posix),
              std::string("etc/audio/a.mp3"));
  FP_CHECK_EQ(fromStoredRelative("/", "etc/audio/a.mp3", Style::Posix),
              std::string("/etc/audio/a.mp3"));
  FP_CHECK_EQ(toStoredRelative("/", "/", Style::Posix), std::string());
}

FP_TEST(paths_relative_windows_to_stored) {
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music)", R"(C:\Music\Artist\Album\a.mp3)",
                               Style::Windows),
              std::string("Artist/Album/a.mp3"));
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music\)", R"(C:\Music\Artist\a.mp3)",
                               Style::Windows),
              std::string("Artist/a.mp3"));
  // Forward-slash input and a differently-cased root are accepted; the file
  // name keeps its original case so a shared DB stays stable.
  FP_CHECK_EQ(toStoredRelative("c:/music", "C:/Music/Artist/A.MP3", Style::Windows),
              std::string("Artist/A.MP3"));
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music)", R"(C:\Music)", Style::Windows),
              std::string());
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music)", R"(D:\Music\a.mp3)", Style::Windows),
              std::string());
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music)", R"(C:\Music2\a.mp3)", Style::Windows),
              std::string());
  FP_CHECK_EQ(toStoredRelative(R"(C:\Music)", R"(C:\Music\..\..\evil)", Style::Windows),
              std::string());
}

FP_TEST(paths_relative_windows_from_stored) {
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", "Artist/Album/a.mp3",
                                 Style::Windows),
              std::string(R"(C:\Music\Artist\Album\a.mp3)"));
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music\)", "Artist/a.mp3", Style::Windows),
              std::string(R"(C:\Music\Artist\a.mp3)"));
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", "", Style::Windows),
              std::string(R"(C:\Music)"));
  // Stored form is '/'-separated but backslashes are tolerated on input.
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", R"(Artist\Album\a.mp3)",
                                 Style::Windows),
              std::string(R"(C:\Music\Artist\Album\a.mp3)"));
}

FP_TEST(paths_relative_windows_rejects_escape) {
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", R"(..\evil.mp3)", Style::Windows),
              std::string());
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", "a/../../evil.mp3", Style::Windows),
              std::string());
  // Absolute stored values (drive, root-relative, UNC) are rejected.
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", R"(C:\Windows\evil.mp3)",
                                 Style::Windows),
              std::string());
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", R"(\Windows\evil.mp3)",
                                 Style::Windows),
              std::string());
  FP_CHECK_EQ(fromStoredRelative(R"(C:\Music)", R"(\\server\share\evil.mp3)",
                                 Style::Windows),
              std::string());
}

FP_TEST(paths_relative_windows_roundtrip) {
  const std::string root = R"(C:\Music)";
  const std::string absolute = R"(C:\Music\Artist\Album\Song Title.MP3)";
  const std::string stored = toStoredRelative(root, absolute, Style::Windows);
  FP_CHECK_EQ(stored, std::string("Artist/Album/Song Title.MP3"));
  FP_CHECK_EQ(fromStoredRelative(root, stored, Style::Windows),
              std::string(R"(C:\Music\Artist\Album\Song Title.MP3)"));
  // Case-insensitive drive/root spelling round-trips to the request's root
  // spelling, and the relative part keeps the stored case.
  FP_CHECK_EQ(fromStoredRelative("c:\\music", "a/b.MP3", Style::Windows),
              std::string(R"(C:\music\a\b.MP3)"));
}

FP_TEST(paths_relative_unc_roundtrip) {
  const std::string root = R"(\\server\share\Media)";
  const std::string absolute = R"(\\server\share\Media\Artist\a.flac)";
  const std::string stored = toStoredRelative(root, absolute, Style::Windows);
  FP_CHECK_EQ(stored, std::string("Artist/a.flac"));
  FP_CHECK_EQ(fromStoredRelative(root, stored, Style::Windows), absolute);
  FP_CHECK_EQ(toStoredRelative(root, root, Style::Windows), std::string());
}
