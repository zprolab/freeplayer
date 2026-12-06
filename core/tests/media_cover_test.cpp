// FreePlayer core — cover-art helper tests.
//
// Ports Metadata.writeEmbeddedCover's reuse/refresh contract
// (Metadata.swift:519-541) and the getCover data-URL shaping
// (FPBridge+Media.swift:12-28).

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>
#include <utility>

#include "fp/media.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
namespace fmedia = fp::media;

namespace {

using Bytes = std::string;

std::string writeFile(const std::string& path, const Bytes& bytes) {
  std::error_code ec;
  fs::create_directories(fs::path(path).parent_path(), ec);
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  out.close();
  return path;
}

Bytes readFile(const std::string& path) {
  std::ifstream in(path, std::ios::binary);
  return Bytes((std::istreambuf_iterator<char>(in)),
               std::istreambuf_iterator<char>());
}

std::string dirName(const std::string& path) {
  return fs::path(path).parent_path().string();
}

}  // namespace

// ── writeEmbeddedCover ─────────────────────────────────────────────────────

FP_TEST(media_write_cover_creates_album_shared_file) {
  const std::string root = fptest::tempDir("cover_write");
  const std::string albumDir = fptest::joinNative(root, "Artist/Album");
  std::error_code ec;
  fs::create_directories(albumDir, ec);
  FP_CHECK(!ec);
  const std::string audioPath = fptest::joinNative(albumDir, "Song.flac");
  writeFile(audioPath, "audio");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + Bytes(32, '\x22');

  const std::string coverPath = fmedia::writeEmbeddedCover(artwork, audioPath);
  FP_CHECK_EQ(coverPath, fptest::joinNative(albumDir, ".covers/cover.jpg"));
  FP_CHECK(fs::is_regular_file(coverPath));
  FP_CHECK_EQ(readFile(coverPath), artwork);
  fptest::removeDir(root);
}

FP_TEST(media_write_cover_creates_missing_directories) {
  const std::string root = fptest::tempDir("cover_mkdir");
  // Neither the album directory nor .covers exists yet (a track path the host
  // imported into a fresh library): createDirectory(withIntermediateDirectories:
  // true) created the whole chain in Swift.
  const std::string audioPath = fptest::joinNative(root, "Artist/Album/Song.flac");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4);
  const std::string coverPath = fmedia::writeEmbeddedCover(artwork, audioPath);
  FP_CHECK_EQ(coverPath, fptest::joinNative(root, "Artist/Album/.covers/cover.jpg"));
  FP_CHECK_EQ(readFile(coverPath), artwork);
  fptest::removeDir(root);
}

FP_TEST(media_write_cover_reuses_byte_identical_file) {
  const std::string root = fptest::tempDir("cover_reuse");
  const std::string albumDir = root + "/Album";
  std::error_code ec;
  fs::create_directories(albumDir, ec);
  const std::string audioPath = albumDir + "/song.mp3";
  writeFile(audioPath, "audio");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + Bytes(16, '\x11');
  const std::string first = fmedia::writeEmbeddedCover(artwork, audioPath);
  FP_CHECK(!first.empty());

  // An "exists -> return" implementation would leave the timestamp alone too,
  // but a needless rewrite would not: pin the timestamp and prove it survives.
  const fs::file_time_type stamp =
      fs::file_time_type::clock::now() - std::chrono::hours(24 * 30);
  fs::last_write_time(first, stamp, ec);
  FP_CHECK(!ec);
  const std::string second = fmedia::writeEmbeddedCover(artwork, audioPath);
  FP_CHECK_EQ(second, first);
  FP_CHECK(fs::last_write_time(first, ec) == stamp);
  FP_CHECK_EQ(readFile(first), artwork);
  fptest::removeDir(root);
}

FP_TEST(media_write_cover_refreshes_different_artwork) {
  const std::string root = fptest::tempDir("cover_refresh");
  const std::string albumDir = root + "/Album";
  std::error_code ec;
  fs::create_directories(albumDir, ec);
  const std::string audioPath = albumDir + "/song.mp3";
  writeFile(audioPath, "audio");
  const Bytes firstArtwork = Bytes("\xFF\xD8\xFF\xE0", 4) + Bytes(8, '\x01');
  const Bytes secondArtwork = Bytes("\x89PNG", 4) + Bytes(8, '\x02');
  const std::string coverPath = fmedia::writeEmbeddedCover(firstArtwork, audioPath);
  FP_CHECK(!coverPath.empty());
  const std::string refreshed = fmedia::writeEmbeddedCover(secondArtwork, audioPath);
  FP_CHECK_EQ(refreshed, coverPath);
  // A re-import must be able to refresh the album's cover, not pin the first
  // artwork ever written for the directory.
  FP_CHECK_EQ(readFile(coverPath), secondArtwork);
  // No temp files are left behind by the atomic write.
  size_t entries = 0;
  for (const auto& entry : fs::directory_iterator(dirName(coverPath), ec)) {
    (void)entry;
    ++entries;
  }
  FP_CHECK_EQ(entries, static_cast<size_t>(1));
  fptest::removeDir(root);
}

FP_TEST(media_write_cover_fails_when_target_is_unusable) {
  const std::string root = fptest::tempDir("cover_fail");
  const std::string albumDir = root + "/Album";
  std::error_code ec;
  fs::create_directories(albumDir + "/.covers/cover.jpg", ec);
  FP_CHECK(!ec);
  // Present but unreadable AND unreplaceable (non-empty directory): the write
  // fails and the caller must record no cover source.
  writeFile(albumDir + "/.covers/cover.jpg/blocker", "x");
  const std::string coverPath =
      fmedia::writeEmbeddedCover("\xFF\xD8\xFF\xE0", albumDir + "/song.mp3");
  FP_CHECK(coverPath.empty());
  fptest::removeDir(root);
}

// ── coverDataUrl ───────────────────────────────────────────────────────────

FP_TEST(media_cover_data_url_mime_by_extension) {
  const std::string root = fptest::tempDir("cover_url");
  const std::string png = writeFile(root + "/cover.png", "abc");
  const std::string jpg = writeFile(root + "/cover.jpg", "abc");
  const std::string jpeg = writeFile(root + "/cover.jpeg", "abc");
  const std::string webp = writeFile(root + "/cover.webp", "abc");
  const std::string unknown = writeFile(root + "/cover.gif", "abc");

  // "abc" -> base64 "YWJj" (no padding needed).
  FP_CHECK_EQ(fmedia::coverDataUrl(png), std::string("data:image/png;base64,YWJj"));
  FP_CHECK_EQ(fmedia::coverDataUrl(jpg), std::string("data:image/jpeg;base64,YWJj"));
  FP_CHECK_EQ(fmedia::coverDataUrl(jpeg), std::string("data:image/jpeg;base64,YWJj"));
  FP_CHECK_EQ(fmedia::coverDataUrl(webp), std::string("data:image/webp;base64,YWJj"));
  // Unknown extensions fall back to image/jpeg, like the Swift handler.
  FP_CHECK_EQ(fmedia::coverDataUrl(unknown), std::string("data:image/jpeg;base64,YWJj"));
  fptest::removeDir(root);
}

FP_TEST(media_cover_data_url_base64_padding) {
  const std::string root = fptest::tempDir("cover_pad");
  const std::string one = writeFile(root + "/one.png", "a");
  const std::string two = writeFile(root + "/two.png", "ab");
  const std::string three = writeFile(root + "/three.png", "abc");
  FP_CHECK_EQ(fmedia::coverDataUrl(one), std::string("data:image/png;base64,YQ=="));
  FP_CHECK_EQ(fmedia::coverDataUrl(two), std::string("data:image/png;base64,YWI="));
  FP_CHECK_EQ(fmedia::coverDataUrl(three), std::string("data:image/png;base64,YWJj"));
  // Binary bytes survive the encoding (0xFF -> "/w==").
  const std::string binary = writeFile(root + "/bin.png", Bytes("\xFF", 1));
  FP_CHECK_EQ(fmedia::coverDataUrl(binary), std::string("data:image/png;base64,/w=="));
  fptest::removeDir(root);
}

FP_TEST(media_cover_data_url_unreadable_is_empty) {
  const std::string root = fptest::tempDir("cover_url_missing");
  FP_CHECK_EQ(fmedia::coverDataUrl(root + "/missing.jpg"), std::string());
  // A directory is not a cover file.
  std::error_code ec;
  fs::create_directories(root + "/dir.jpg", ec);
  FP_CHECK_EQ(fmedia::coverDataUrl(root + "/dir.jpg"), std::string());
  fptest::removeDir(root);
}
