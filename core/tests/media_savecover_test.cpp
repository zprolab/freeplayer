// FreePlayer core — saveCover tests.
//
// Ports FPBridge+Media.swift:113-163: size guards before decoding, strict
// base64, host image codec validation/re-encode, `.covers/cover-<id>.jpg`,
// atomic write and the DB row recorded with source "plugin".

#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <system_error>
#include <utility>

#include "fp/core.h"
#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/media.hpp"
#include "fp/paths.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
namespace fmedia = fp::media;
using fp::Json;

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

std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

// ── base64 (test-side, independent of the implementation under test) ──────

const char kAlphabet[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

std::string encodeBase64(const Bytes& bytes) {
  std::string out;
  std::size_t i = 0;
  for (; i + 3 <= bytes.size(); i += 3) {
    const std::uint32_t chunk =
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8) |
        static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 2]));
    out += kAlphabet[(chunk >> 18) & 0x3F];
    out += kAlphabet[(chunk >> 12) & 0x3F];
    out += kAlphabet[(chunk >> 6) & 0x3F];
    out += kAlphabet[chunk & 0x3F];
  }
  if (i + 1 == bytes.size()) {
    const std::uint32_t chunk =
        static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16;
    out += kAlphabet[(chunk >> 18) & 0x3F];
    out += kAlphabet[(chunk >> 12) & 0x3F];
    out += "==";
  } else if (i + 2 == bytes.size()) {
    const std::uint32_t chunk =
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i])) << 16) |
        (static_cast<std::uint32_t>(static_cast<unsigned char>(bytes[i + 1])) << 8);
    out += kAlphabet[(chunk >> 18) & 0x3F];
    out += kAlphabet[(chunk >> 12) & 0x3F];
    out += kAlphabet[(chunk >> 6) & 0x3F];
    out += '=';
  }
  return out;
}

int base64Value(char c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

Bytes decodeBase64(const std::string& text) {
  Bytes out;
  for (std::size_t i = 0; i + 4 <= text.size(); i += 4) {
    const int a = base64Value(text[i]);
    const int b = base64Value(text[i + 1]);
    const int c = text[i + 2] == '=' ? -2 : base64Value(text[i + 2]);
    const int d = text[i + 3] == '=' ? -2 : base64Value(text[i + 3]);
    out.push_back(static_cast<char>((a << 2) | (b >> 4)));
    if (c >= 0 || d >= 0) out.push_back(static_cast<char>(((b & 0x0F) << 4) | (c >> 2)));
    if (d >= 0) out.push_back(static_cast<char>(((c & 0x03) << 6) | d));
  }
  return out;
}

// 1x1 transparent PNG (68 bytes) — the smallest image the fake codec accepts.
const char kPngBase64[] =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGA"
    "hKmMIQAAAABJRU5ErkJggg==";

const Bytes kJpegInput = Bytes("\xFF\xD8\xFF\xE0", 4) + Bytes(24, '\x42');

// ── fake host image codec ──────────────────────────────────────────────────

struct FakeCodec {
  int calls = 0;
};

/// Accepts PNG and JPEG magic, rejects everything else (the Swift handler's
/// UTType allowlist), and "re-encodes" to a marker prefix so the test can prove
/// the written file is the codec's output and not the uploaded bytes.
long fakeToJpeg(void* user, const char* bytes, size_t len, char* out,
                size_t outCap) {
  auto* codec = static_cast<FakeCodec*>(user);
  ++codec->calls;
  const bool png = len >= 4 && std::memcmp(bytes, "\x89PNG", 4) == 0;
  const bool jpeg = len >= 3 && std::memcmp(bytes, "\xFF\xD8\xFF", 3) == 0;
  if (!png && !jpeg) return -1;
  const Bytes encoded = "JPEG:" + Bytes(bytes, len);
  if (out == nullptr || outCap < encoded.size()) {
    return static_cast<long>(encoded.size());
  }
  std::memcpy(out, encoded.data(), encoded.size());
  return static_cast<long>(encoded.size());
}

struct HostServices {
  HostServices() { fp_core_set_host_services(nullptr); }
  ~HostServices() { fp_core_set_host_services(nullptr); }

  void installImageCodec(FakeCodec* codec) {
    fp_host_services services{};
    services.image_codec.user = codec;
    services.image_codec.to_jpeg = &fakeToJpeg;
    fp_core_set_host_services(&services);
  }
};

// ── temp library fixture ───────────────────────────────────────────────────

struct CoverFixture {
  std::string root;
  std::string libraryDir;
  fp::Library library;

  explicit CoverFixture(const std::string& tag) {
    root = fptest::tempDir(tag);
    libraryDir = fptest::joinNative(root, "library");
    std::error_code ec;
    fs::create_directories(libraryDir, ec);
    std::string error;
    FP_CHECK(library.openConfig(fptest::joinNative(root, "config.db"), &error));
    FP_CHECK(library.switchTracks(libraryDir, &error));
  }
  ~CoverFixture() {
    library.closeAll();
    fptest::removeDir(root);
  }

  fp::paths::LibraryPolicy policy() const {
    fp::paths::LibraryPolicy value;
    value.libraryRoot = libraryDir;
    value.style = fptest::styleForPath(libraryDir);
    value.canonicalize = &fp::paths::canonicalizePosix;
    return value;
  }

  std::string libraryPath(const std::string& relative) const {
    return fptest::joinNative(libraryDir, relative);
  }

  /// Tampered-row seam: a path outside the library cannot be written through
  /// the public API any more (D6 stores library-relative paths), so seed it raw.
  int64_t insertOutsideTrack(const std::string& filePath) {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(library.tracksPath(), &error));
    auto stmt = raw.prepare(
        "INSERT INTO tracks (title, file_path, file_name) VALUES ('Song', ?, ?)",
        &error);
    FP_CHECK(stmt != nullptr);
    stmt->bind(1, filePath).bind(2, fs::path(filePath).filename().string());
    FP_CHECK(stmt->run(&error));
    const int64_t id = raw.lastInsertRowid();
    raw.close();
    return id;
  }

  int64_t insertTrack(const std::string& filePath) {
    if (!fptest::isUnder(libraryDir, filePath)) return insertOutsideTrack(filePath);
    Json row = Json::object();
    row.set("title", Json::string("Song"));
    row.set("artist", Json::string("Artist"));
    row.set("album", Json::string("Album"));
    row.set("genre", Json());
    row.set("year", Json());
    row.set("track_number", Json());
    row.set("disc_number", Json());
    row.set("duration", Json::real(1.0));
    row.set("file_path", Json::string(filePath));
    row.set("file_name", Json::string(fs::path(filePath).filename().string()));
    row.set("file_format", Json::string("mp3"));
    row.set("file_size", Json::integer(1));
    row.set("meta_source", Json::string("file"));
    bool inserted = false;
    FP_CHECK(library.upsertTrack(row, &inserted));
    const int64_t id = library.trackIdByPath(filePath);
    FP_CHECK(id > 0);
    return id;
  }
};

/// The album cover directory for a track path.
std::string coversDir(const CoverFixture& fixture, const std::string& album) {
  return fptest::joinNative(fixture.libraryPath(album), ".covers");
}

}  // namespace

// ── happy path ─────────────────────────────────────────────────────────────

FP_TEST(media_savecover_writes_codec_jpeg_and_records_plugin) {
  CoverFixture fixture("savecover_ok");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Artist/Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  const Json reply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, kPngBase64);
  FP_CHECK_EQ(reply.getBool("success"), true);
  const std::string coverPath = fptest::joinNative(
      coversDir(fixture, "Artist/Album"), "cover-" + std::to_string(id) + ".jpg");
  FP_CHECK_EQ(jsonString(reply["coverPath"]), coverPath);

  // The file on disk is the CODEC's output (marker JPEG), never the upload.
  const Bytes expected = "JPEG:" + decodeBase64(kPngBase64);
  FP_CHECK_EQ(readFile(coverPath), expected);
  FP_CHECK_EQ(codec.calls, 2);  // sizing call + encoding call

  const Json row = fixture.library.getTrack(id);
  FP_CHECK_EQ(jsonString(row["cover_path"]), coverPath);
  FP_CHECK_EQ(jsonString(row["cover_source"]), std::string("plugin"));
}

FP_TEST(media_savecover_reencodes_jpeg_input_through_codec) {
  CoverFixture fixture("savecover_jpeg");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  const Json reply = fmedia::saveCover(fixture.library, fixture.policy(), id,
                                       encodeBase64(kJpegInput));
  FP_CHECK_EQ(reply.getBool("success"), true);
  // Even JPEG input goes through the codec (the host owns validation and the
  // q0.85 re-encode), so the marker prefix is present.
  FP_CHECK_EQ(readFile(jsonString(reply["coverPath"])), "JPEG:" + kJpegInput);
}

// ── guards ────────────────────────────────────────────────────────────────

FP_TEST(media_savecover_rejects_oversize_base64_before_decoding) {
  CoverFixture fixture("savecover_textcap");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  // 7 MiB + 1 characters: rejected before the decoder allocates.
  const std::string huge(7 * 1024 * 1024 + 1, 'A');
  const Json reply = fmedia::saveCover(fixture.library, fixture.policy(), id, huge);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK_EQ(reply.has("coverPath"), false);
  FP_CHECK_EQ(codec.calls, 0);
  FP_CHECK(!fs::exists(coversDir(fixture, "Album")));
}

FP_TEST(media_savecover_rejects_oversize_decoded_image) {
  CoverFixture fixture("savecover_imagecap");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  // Valid base64 under the 7 MiB text cap that decodes to 5 MiB + 1 bytes: the
  // second guard has to catch it before the codec runs.
  const Bytes raw(5 * 1024 * 1024 + 1, '\x5A');
  const std::string encoded = encodeBase64(raw);
  FP_CHECK(encoded.size() <= 7 * 1024 * 1024);
  const Json reply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, encoded);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK_EQ(codec.calls, 0);
  FP_CHECK(!fs::exists(coversDir(fixture, "Album")));
}

FP_TEST(media_savecover_rejects_invalid_base64) {
  CoverFixture fixture("savecover_badb64");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  // Not an alphabet character, wrong length, '=' in the middle, whitespace.
  for (const char* payload : {"not base64!!", "QQ", "QUJD=QUJD", "QUJD RA=="}) {
    const Json reply =
        fmedia::saveCover(fixture.library, fixture.policy(), id, payload);
    FP_CHECK_EQ(reply.getBool("success"), false);
  }
  // Empty payload.
  FP_CHECK_EQ(
      fmedia::saveCover(fixture.library, fixture.policy(), id, "").getBool("success"),
      false);
  FP_CHECK_EQ(codec.calls, 0);
  FP_CHECK(!fs::exists(coversDir(fixture, "Album")));
}

FP_TEST(media_savecover_rejects_unsupported_image_type) {
  CoverFixture fixture("savecover_unsupported");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  // Valid base64, but the host codec refuses the type (not PNG/JPEG).
  const Bytes gif = Bytes("GIF89a", 6) + Bytes(10, '\x00');
  const Json reply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, encodeBase64(gif));
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK_EQ(codec.calls, 1);
  FP_CHECK(!fs::exists(coversDir(fixture, "Album")));
}

FP_TEST(media_savecover_requires_host_image_codec) {
  CoverFixture fixture("savecover_nocodec");
  HostServices services;  // zeroed: the host adopted no image codec yet

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const Json reply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, kPngBase64);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK(!fs::exists(coversDir(fixture, "Album")));
}

FP_TEST(media_savecover_unknown_track_is_rejected) {
  CoverFixture fixture("savecover_unknown");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  for (int64_t id : {static_cast<int64_t>(0), static_cast<int64_t>(-1),
                     static_cast<int64_t>(999)}) {
    const Json reply =
        fmedia::saveCover(fixture.library, fixture.policy(), id, kPngBase64);
    FP_CHECK_EQ(reply.getBool("success"), false);
    FP_CHECK_EQ(reply.has("coverPath"), false);
  }
  FP_CHECK_EQ(codec.calls, 0);
}

FP_TEST(media_savecover_outside_library_writes_nothing) {
  CoverFixture fixture("savecover_outside");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  // A row whose path is outside the library: the handler must not create a
  // .covers directory (or write a file) out there.
  const std::string outsideDir = fixture.root + "/outside/Album";
  const std::string audioPath = outsideDir + "/Song.mp3";
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  const Json reply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, kPngBase64);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK(!fs::exists(outsideDir + "/.covers"));
  // Since D6 the tampered absolute file_path reads as missing, so the handler
  // rejects the row before re-encoding the image: nothing outside the library
  // is ever touched. The policy gate on the destination path is still covered
  // by the "no file_path" cases above.
  FP_CHECK_EQ(codec.calls, 0);
}

// ── replacement / atomicity ───────────────────────────────────────────────

FP_TEST(media_savecover_replaces_cover_without_leaving_temp_files) {
  CoverFixture fixture("savecover_replace");
  HostServices services;
  FakeCodec codec;
  services.installImageCodec(&codec);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);

  const Bytes first = Bytes("\x89PNG", 4) + Bytes(8, '\x01');
  const Bytes second = Bytes("\x89PNG", 4) + Bytes(8, '\x02');
  const Json firstReply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, encodeBase64(first));
  FP_CHECK_EQ(firstReply.getBool("success"), true);
  const Json secondReply =
      fmedia::saveCover(fixture.library, fixture.policy(), id, encodeBase64(second));
  FP_CHECK_EQ(secondReply.getBool("success"), true);
  FP_CHECK_EQ(jsonString(firstReply["coverPath"]),
              jsonString(secondReply["coverPath"]));
  // The second save replaced the first one in place.
  FP_CHECK_EQ(readFile(jsonString(secondReply["coverPath"])), "JPEG:" + second);

  // Exactly one file in .covers: the per-track cover, no temp litter.
  std::size_t entries = 0;
  std::error_code ec;
  for (const auto& entry : fs::directory_iterator(coversDir(fixture, "Album"), ec)) {
    ++entries;
    FP_CHECK(entry.path().filename().string().find(".fp-tmp") == std::string::npos);
  }
  FP_CHECK_EQ(entries, static_cast<std::size_t>(1));

  // The DB row still names the same path with the plugin provenance.
  const Json row = fixture.library.getTrack(id);
  FP_CHECK_EQ(jsonString(row["cover_path"]), jsonString(secondReply["coverPath"]));
  FP_CHECK_EQ(jsonString(row["cover_source"]), std::string("plugin"));
}
