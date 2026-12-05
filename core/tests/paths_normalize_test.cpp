// Tests for fp::paths::normalize / isLexicallyInside — the pure lexical layer.
//
// Windows semantics are exercised on macOS on purpose: the Windows host will
// consume exactly this code, so its grammar has to be testable without a VM
// (docs/multi-platform-shell-plan.md §11).

#include <string>

#include "fp/paths.hpp"
#include "test_util.hpp"

namespace {

using fp::paths::Style;

std::string norm(const std::string& path, Style style = Style::Posix,
                 bool foldCase = false) {
  return fp::paths::normalize(path, style, foldCase);
}

bool inside(const std::string& root, const std::string& path,
            Style style = Style::Posix) {
  return fp::paths::isLexicallyInside(root, path, style);
}

}  // namespace

FP_TEST(paths_normalize_posix_basics) {
  FP_CHECK_EQ(norm(""), std::string());
  FP_CHECK_EQ(norm("."), std::string());
  FP_CHECK_EQ(norm("./"), std::string());
  FP_CHECK_EQ(norm("/"), std::string("/"));
  FP_CHECK_EQ(norm("//"), std::string("/"));
  FP_CHECK_EQ(norm("a"), std::string("a"));
  FP_CHECK_EQ(norm("./a"), std::string("a"));
  FP_CHECK_EQ(norm("a/./b"), std::string("a/b"));
  FP_CHECK_EQ(norm("/a/./b"), std::string("/a/b"));
  FP_CHECK_EQ(norm("/a/b/../c"), std::string("/a/c"));
  FP_CHECK_EQ(norm("/a/../../b"), std::string("/b"));  // clamped at the root
  FP_CHECK_EQ(norm("a/.."), std::string());
  FP_CHECK_EQ(norm("a/../../b"), std::string("../b"));  // leading .. is kept
}

FP_TEST(paths_normalize_posix_separators_trailing) {
  FP_CHECK_EQ(norm("//a///b//"), std::string("/a/b"));
  FP_CHECK_EQ(norm("/a/"), std::string("/a"));
  FP_CHECK_EQ(norm("/a/b///"), std::string("/a/b"));
  FP_CHECK_EQ(norm("a//b"), std::string("a/b"));
  // A backslash is an ordinary byte in the POSIX grammar, not a separator.
  FP_CHECK_EQ(norm(R"(a\b)", Style::Posix), std::string(R"(a\b)"));
  FP_CHECK_EQ(norm(R"(/a\b/c)", Style::Posix), std::string(R"(/a\b/c)"));
}

FP_TEST(paths_normalize_posix_case_fold) {
  FP_CHECK_EQ(norm("/A/B", Style::Posix, true), std::string("/a/b"));
  FP_CHECK_EQ(norm("/A/B", Style::Posix, false), std::string("/A/B"));
  // UTF-8 bytes are never lower-cased (ASCII-only folding, no locale).
  FP_CHECK_EQ(norm("/Bj\xC3\xB6rk", Style::Posix, true),
              std::string("/bj\xC3\xB6rk"));
}

FP_TEST(paths_normalize_windows_drive_and_separators) {
  FP_CHECK_EQ(norm(R"(C:\Music)", Style::Windows), std::string(R"(C:\Music)"));
  // Both separators are accepted on input; output uses backslashes.
  FP_CHECK_EQ(norm("C:/Music/Artist", Style::Windows),
              std::string(R"(C:\Music\Artist)"));
  FP_CHECK_EQ(norm("c:\\Music\\", Style::Windows), std::string(R"(C:\Music)"));
  FP_CHECK_EQ(norm(R"(C:/a\b/../c)", Style::Windows), std::string(R"(C:\a\c)"));
  FP_CHECK_EQ(norm("C:////a", Style::Windows), std::string(R"(C:\a)"));
  FP_CHECK_EQ(norm(R"(C:\a\..\..\b)", Style::Windows), std::string(R"(C:\b)"));
  FP_CHECK_EQ(norm("a//b/./c/", Style::Windows), std::string(R"(a\b\c)"));
  FP_CHECK_EQ(norm(R"(a\..\..\b)", Style::Windows), std::string(R"(..\b)"));
}

FP_TEST(paths_normalize_windows_roots) {
  FP_CHECK_EQ(norm("C:\\", Style::Windows), std::string(R"(C:\)"));
  FP_CHECK_EQ(norm("C:/", Style::Windows), std::string(R"(C:\)"));
  FP_CHECK_EQ(norm("C:\\..\\..", Style::Windows), std::string(R"(C:\)"));
  // Root-relative path: one leading separator, no drive.
  FP_CHECK_EQ(norm("\\foo", Style::Windows), std::string(R"(\foo)"));
  FP_CHECK_EQ(norm("\\", Style::Windows), std::string(R"(\)"));
  // Forward-slash form is accepted and normalised.
  FP_CHECK_EQ(norm("/foo/bar", Style::Windows), std::string(R"(\foo\bar)"));
}

FP_TEST(paths_normalize_windows_unc) {
  // Documented behaviour: a leading double separator is a UNC root, ".." is
  // clamped at the share so the server/share cannot be popped.
  FP_CHECK_EQ(norm(R"(\\server\share)", Style::Windows),
              std::string(R"(\\server\share)"));
  FP_CHECK_EQ(norm("//server/share/a/../b", Style::Windows),
              std::string(R"(\\server\share\b)"));
  FP_CHECK_EQ(norm(R"(\\server\share\..\..\x)", Style::Windows),
              std::string(R"(\\server\share\x)"));
  FP_CHECK_EQ(norm(R"(\\server\share\)", Style::Windows),
              std::string(R"(\\server\share)"));
}

FP_TEST(paths_normalize_windows_case_fold) {
  // Drive letter is always upper-cased; foldCase lower-cases the rest.
  FP_CHECK_EQ(norm(R"(c:\Music\Artist)", Style::Windows),
              std::string(R"(C:\Music\Artist)"));
  FP_CHECK_EQ(norm(R"(c:\Music\Artist)", Style::Windows, true),
              std::string(R"(C:\music\artist)"));
  FP_CHECK_EQ(norm(R"(c:\Music)", Style::Windows, true), std::string(R"(C:\music)"));
  FP_CHECK_EQ(norm("c:\\", Style::Windows, true), std::string(R"(C:\)"));
}

FP_TEST(paths_normalize_windows_drive_relative_is_documented) {
  // Drive-relative paths ("C:foo", no separator after the colon) are outside
  // the policy contract. They are total, keep the relative spelling and only
  // upper-case the drive letter; hosts must pass absolute paths.
  FP_CHECK_EQ(norm(R"(c:foo\bar)", Style::Windows), std::string(R"(C:foo\bar)"));
  FP_CHECK_EQ(norm("c:", Style::Windows), std::string("C:"));
}

FP_TEST(paths_normalize_is_pure) {
  // No filesystem access: an obviously non-existent path still normalises.
  FP_CHECK_EQ(norm("/definitely/not/here/../there/file.mp3"),
              std::string("/definitely/not/there/file.mp3"));
  FP_CHECK_EQ(norm(R"(Z:\no\such\dir\..\file)", Style::Windows),
              std::string(R"(Z:\no\such\file)"));
}

FP_TEST(paths_lexically_inside_posix) {
  FP_CHECK(inside("/lib", "/lib/a.mp3"));
  FP_CHECK(inside("/lib", "/lib/Artist/Album/a.mp3"));
  FP_CHECK(inside("/lib", "/lib"));
  FP_CHECK(inside("/lib", "/lib/"));
  FP_CHECK(inside("/", "/anything/at/all"));
  FP_CHECK(inside("rel", "rel/a"));
  FP_CHECK(!inside("/lib", "/libx/a.mp3"));  // no raw-prefix match
  FP_CHECK(!inside("/lib", "/lib/../etc/passwd"));
  FP_CHECK(!inside("/lib", "/etc/passwd"));
  FP_CHECK(!inside("/lib", ""));
  FP_CHECK(!inside("", "/lib/a.mp3"));  // an unset root encloses nothing
  FP_CHECK(!inside("/", "relative/path"));  // never absolute
}

FP_TEST(paths_lexically_inside_windows) {
  FP_CHECK(inside(R"(C:\Music)", R"(C:\Music\a.mp3)", Style::Windows));
  FP_CHECK(inside(R"(C:\Music)", R"(C:\Music)", Style::Windows));
  FP_CHECK(inside("C:/Music", R"(C:\Music\a.mp3)", Style::Windows));
  // Case-insensitive volumes: containment folds case.
  FP_CHECK(inside(R"(C:\Music)", R"(c:\music\a.MP3)", Style::Windows));
  FP_CHECK(inside(R"(C:\Music)", R"(c:\MUSIC)", Style::Windows));
  FP_CHECK(!inside(R"(C:\Music)", R"(C:\Music2\a.mp3)", Style::Windows));
  FP_CHECK(!inside(R"(C:\Music)", R"(D:\Music\a.mp3)", Style::Windows));
  FP_CHECK(inside(R"(C:\)", R"(C:\Music)", Style::Windows));  // drive root accepts
  FP_CHECK(!inside(R"(C:\Music)", R"(C:\Music\..\..\Windows\evil)", Style::Windows));
}

FP_TEST(paths_lexically_inside_unc) {
  FP_CHECK(inside(R"(\\server\share)", R"(\\server\share\a.mp3)", Style::Windows));
  FP_CHECK(inside(R"(\\server\share)", R"(\\server\share)", Style::Windows));
  FP_CHECK(!inside(R"(\\server\share)", R"(\\server\other\a.mp3)", Style::Windows));
  FP_CHECK(!inside(R"(\\server\share)", R"(\\server\sharex\a.mp3)", Style::Windows));
}
