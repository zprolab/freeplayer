// Tests for fp::paths::sanitizeName / sanitizeRelativePath — portable file
// names for a library shared between macOS and Windows (D6).

#include <string>

#include "fp/paths.hpp"
#include "test_util.hpp"

namespace {

using fp::paths::sanitizeName;
using fp::paths::sanitizeRelativePath;
using fp::paths::Style;

}  // namespace

FP_TEST(paths_sanitize_forbidden_characters) {
  const char* forbidden = "<>:\"/\\|?*";
  for (const char* c = forbidden; *c != '\0'; ++c) {
    std::string name = "a";
    name.push_back(*c);
    name += "b";
    FP_CHECK_EQ(sanitizeName(name), std::string("a_b"));
  }
  // Control bytes and DEL are replaced too.
  FP_CHECK_EQ(sanitizeName(std::string("a\x01" "b", 3)), std::string("a_b"));
  FP_CHECK_EQ(sanitizeName(std::string("a\tb", 3)), std::string("a_b"));
  FP_CHECK_EQ(sanitizeName(std::string("a\x1f" "b", 3)), std::string("a_b"));
  FP_CHECK_EQ(sanitizeName(std::string("a\x7f" "b", 3)), std::string("a_b"));
  // A separator can never survive inside one component (S4 traversal defence).
  FP_CHECK_EQ(sanitizeName("Artist/Album"), std::string("Artist_Album"));
  FP_CHECK_EQ(sanitizeName(R"(Artist\Album)"), std::string("Artist_Album"));
}

FP_TEST(paths_sanitize_keeps_unicode) {
  // UTF-8 multi-byte sequences pass through byte-for-byte.
  FP_CHECK_EQ(sanitizeName("Bj\xC3\xB6rk"), std::string("Bj\xC3\xB6rk"));
  FP_CHECK_EQ(sanitizeName("\xE5\x91\xA8\xE6\x9D\xB0\xE4\xBC\xA6"),
              std::string("\xE5\x91\xA8\xE6\x9D\xB0\xE4\xBC\xA6"));
  FP_CHECK_EQ(sanitizeName("\xF0\x9F\x98\x80 mix"),
              std::string("\xF0\x9F\x98\x80 mix"));
}

FP_TEST(paths_sanitize_reserved_device_names) {
  // Windows reserved device names are prefixed with '_' so the file can be
  // created on every platform, with or without an extension.
  FP_CHECK_EQ(sanitizeName("CON"), std::string("_CON"));
  FP_CHECK_EQ(sanitizeName("con"), std::string("_con"));
  FP_CHECK_EQ(sanitizeName("Con"), std::string("_Con"));
  FP_CHECK_EQ(sanitizeName("PRN"), std::string("_PRN"));
  FP_CHECK_EQ(sanitizeName("AUX"), std::string("_AUX"));
  FP_CHECK_EQ(sanitizeName("NUL"), std::string("_NUL"));
  FP_CHECK_EQ(sanitizeName("COM1"), std::string("_COM1"));
  FP_CHECK_EQ(sanitizeName("com9"), std::string("_com9"));
  FP_CHECK_EQ(sanitizeName("LPT1"), std::string("_LPT1"));
  FP_CHECK_EQ(sanitizeName("LPT9.txt"), std::string("_LPT9.txt"));
  FP_CHECK_EQ(sanitizeName("NUL.txt"), std::string("_NUL.txt"));
  FP_CHECK_EQ(sanitizeName("con.mp3"), std::string("_con.mp3"));
  // Trailing dots/spaces are trimmed first, so "CON." and "CON .txt" are CON.
  FP_CHECK_EQ(sanitizeName("CON."), std::string("_CON"));
  FP_CHECK_EQ(sanitizeName("CON .txt"), std::string("_CON .txt"));
}

FP_TEST(paths_sanitize_device_lookalikes_untouched) {
  FP_CHECK_EQ(sanitizeName("CONSOLE"), std::string("CONSOLE"));
  FP_CHECK_EQ(sanitizeName("CON_"), std::string("CON_"));
  FP_CHECK_EQ(sanitizeName("_CON"), std::string("_CON"));
  FP_CHECK_EQ(sanitizeName("COM0"), std::string("COM0"));
  FP_CHECK_EQ(sanitizeName("COM10"), std::string("COM10"));
  FP_CHECK_EQ(sanitizeName("LPT"), std::string("LPT"));
  FP_CHECK_EQ(sanitizeName("My CON"), std::string("My CON"));
}

FP_TEST(paths_sanitize_trailing_dots_and_spaces) {
  FP_CHECK_EQ(sanitizeName("name."), std::string("name"));
  FP_CHECK_EQ(sanitizeName("name..."), std::string("name"));
  FP_CHECK_EQ(sanitizeName("name "), std::string("name"));
  FP_CHECK_EQ(sanitizeName("name   "), std::string("name"));
  FP_CHECK_EQ(sanitizeName("name. . "), std::string("name"));
  // Interior dots/spaces are legal and preserved.
  FP_CHECK_EQ(sanitizeName("01. Song Name"), std::string("01. Song Name"));
}

FP_TEST(paths_sanitize_empty_and_dot_only) {
  FP_CHECK_EQ(sanitizeName(""), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName("."), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName(".."), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName("..."), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName("   "), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName(". . "), std::string("unknown"));
  FP_CHECK_EQ(sanitizeName("///"), std::string("___"));
}

FP_TEST(paths_sanitize_component_byte_cap) {
  // 300 ASCII bytes -> exactly 255 UTF-8 bytes.
  const std::string longAscii(300, 'a');
  const std::string capped = sanitizeName(longAscii);
  FP_CHECK_EQ(capped.size(), static_cast<std::size_t>(255));
  FP_CHECK_EQ(capped, longAscii.substr(0, 255));
}

FP_TEST(paths_sanitize_utf8_boundary_cap) {
  // Two-byte code point repeated: 200 * 2 = 400 bytes. The 255-byte cap must
  // land on a code point boundary (254 bytes = 127 complete code points).
  std::string twoByte;
  for (int i = 0; i < 200; ++i) twoByte += "\xC3\xA9";
  const std::string capped = sanitizeName(twoByte);
  FP_CHECK_EQ(capped.size(), static_cast<std::size_t>(254));
  FP_CHECK_EQ(capped, twoByte.substr(0, 254));
  FP_CHECK(capped.size() % 2 == 0);

  // Four-byte code point: 64 emoji = 256 bytes; the cut backs off to 252 so a
  // sequence is never split.
  std::string fourByte;
  for (int i = 0; i < 64; ++i) fourByte += "\xF0\x9F\x98\x80";
  const std::string cappedFour = sanitizeName(fourByte);
  FP_CHECK_EQ(cappedFour.size(), static_cast<std::size_t>(252));
  FP_CHECK_EQ(cappedFour, fourByte.substr(0, 252));
}

FP_TEST(paths_sanitize_relative_basic) {
  FP_CHECK_EQ(sanitizeRelativePath("Artist/Album"), std::string("Artist/Album"));
  FP_CHECK_EQ(sanitizeRelativePath("Artist//Album/"), std::string("Artist/Album"));
  FP_CHECK_EQ(sanitizeRelativePath("./Artist/./Album"), std::string("Artist/Album"));
  FP_CHECK_EQ(sanitizeRelativePath("A/B/C"), std::string("A/B/C"));
}

FP_TEST(paths_sanitize_relative_blocks_dotdot) {
  // ".." components must never survive as traversal; they become "unknown".
  FP_CHECK_EQ(sanitizeRelativePath("../etc"), std::string("unknown/etc"));
  FP_CHECK_EQ(sanitizeRelativePath("a/../b"), std::string("a/unknown/b"));
  FP_CHECK_EQ(sanitizeRelativePath("a/../../../../b"),
              std::string("a/unknown/unknown/unknown/unknown/b"));
}

FP_TEST(paths_sanitize_relative_empty_becomes_unknown) {
  FP_CHECK_EQ(sanitizeRelativePath(""), std::string("unknown"));
  FP_CHECK_EQ(sanitizeRelativePath("."), std::string("unknown"));
  FP_CHECK_EQ(sanitizeRelativePath("/"), std::string("unknown"));
  FP_CHECK_EQ(sanitizeRelativePath("..."), std::string("unknown"));
}

FP_TEST(paths_sanitize_relative_style_separator) {
  // Windows style produces backslashes for on-disk use; the stored form is
  // produced by toStoredRelative() and is always '/'-separated.
  FP_CHECK_EQ(sanitizeRelativePath("Artist\\Album", Style::Windows),
              std::string("Artist\\Album"));
  FP_CHECK_EQ(sanitizeRelativePath("Artist/Album", Style::Windows),
              std::string("Artist\\Album"));
  FP_CHECK_EQ(sanitizeRelativePath("Artist\\Album", Style::Posix),
              std::string("Artist/Album"));
}

FP_TEST(paths_sanitize_relative_total_cap) {
  // 20 components x 20 chars = 419 characters; capped at 240 UTF-16 units:
  // 11 components (20 + 10*21 = 230) plus a truncation to 9 chars in the 12th.
  std::string path;
  for (int i = 0; i < 20; ++i) {
    if (i != 0) path.push_back('/');
    path += std::string(20, 'a');
  }
  const std::string capped = sanitizeRelativePath(path);
  FP_CHECK_EQ(capped.size(), static_cast<std::size_t>(240));
  std::string expected;
  for (int i = 0; i < 11; ++i) {
    if (i != 0) expected.push_back('/');
    expected += std::string(20, 'a');
  }
  expected.push_back('/');
  expected += std::string(9, 'a');
  FP_CHECK_EQ(capped, expected);
  FP_CHECK(capped.back() != '/');
}

FP_TEST(paths_sanitize_relative_utf16_units) {
  // The whole-path cap is measured in UTF-16 code units (the unit Windows
  // MAX_PATH counts): an emoji is 2 units but 4 UTF-8 bytes. 60 components of
  // two emoji each = 299 units; the cap keeps 48 components (239 units, 431
  // bytes) and cannot fit a 49th (244 units). A byte-based cap would have
  // stopped much earlier, so this pins the documented unit.
  std::string emojiPath;
  for (int i = 0; i < 60; ++i) {
    if (i != 0) emojiPath.push_back('/');
    emojiPath += "\xF0\x9F\x98\x80\xF0\x9F\x98\x80";
  }
  const std::string capped = sanitizeRelativePath(emojiPath);
  FP_CHECK_EQ(capped.size(), static_cast<std::size_t>(431));
  std::size_t separators = 0;
  for (const char c : capped) {
    if (c == '/') ++separators;
  }
  FP_CHECK_EQ(separators, static_cast<std::size_t>(47));  // 48 components kept
}
