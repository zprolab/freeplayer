// FreePlayer core — getLrc tests.
//
// Ports FPBridge+Media.swift:31-60 (recorded path wins, sidecar fallback,
// policy gate, host text-decoder chain). The encoding chain itself lives in the
// host, so the fake decoder registered here proves the core calls it with the
// raw file bytes and turns -1 into JSON null.

#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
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

// ── fake host text decoder ─────────────────────────────────────────────────

struct FakeDecoder {
  int calls = 0;
  bool fail = false;
};

long fakeDecode(void* user, const char* bytes, size_t len, char* out,
                size_t outCap) {
  auto* decoder = static_cast<FakeDecoder*>(user);
  ++decoder->calls;
  if (decoder->fail) return -1;
  const Bytes decoded = "utf8:" + Bytes(bytes, len);
  if (out == nullptr || outCap < decoded.size()) {
    return static_cast<long>(decoded.size());
  }
  std::memcpy(out, decoded.data(), decoded.size());
  return static_cast<long>(decoded.size());
}

/// Installs exactly the given service table and zeroes it on destruction, so a
/// failing check cannot leak global host state into the next test.
struct HostServices {
  HostServices() { fp_core_set_host_services(nullptr); }
  ~HostServices() { fp_core_set_host_services(nullptr); }

  void installTextDecoder(FakeDecoder* decoder) {
    fp_host_services services{};
    services.text_decoder.user = decoder;
    services.text_decoder.decode = &fakeDecode;
    fp_core_set_host_services(&services);
  }
};

// ── temp library fixture ───────────────────────────────────────────────────

struct LrcFixture {
  std::string root;
  std::string libraryDir;
  fp::Library library;

  explicit LrcFixture(const std::string& tag) {
    root = fptest::tempDir(tag);
    libraryDir = fptest::joinNative(root, "library");
    std::error_code ec;
    fs::create_directories(libraryDir, ec);
    std::string error;
    FP_CHECK(library.openConfig(fptest::joinNative(root, "config.db"), &error));
    FP_CHECK(library.switchTracks(libraryDir, &error));
  }
  ~LrcFixture() {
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

std::string jsonString(const Json& value) {
  return value.isString() ? value.asString() : std::string();
}

}  // namespace

// ── the recorded path wins ─────────────────────────────────────────────────

FP_TEST(media_lrc_reads_recorded_path_through_host_decoder) {
  LrcFixture fixture("lrc_recorded");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Artist/Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const Bytes raw = Bytes("\xE6\xAD\x8C\xE8\xAF\x8D", 6);  // GB18030-ish bytes
  const std::string lrcPath = fixture.libraryPath("Artist/Album/Song.lrc");
  writeFile(lrcPath, raw);
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath),
                                       Json::string("plugin")));

  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isObject());
  FP_CHECK_EQ(jsonString(reply["content"]), std::string("utf8:") + raw);
  FP_CHECK_EQ(jsonString(reply["path"]), lrcPath);
  FP_CHECK_EQ(jsonString(reply["source"]), std::string("plugin"));
  FP_CHECK_EQ(decoder.calls, 1);
}

FP_TEST(media_lrc_preserves_recorded_source_vocabulary) {
  LrcFixture fixture("lrc_source");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string lrcPath = fixture.libraryPath("Album/Song.42.lrc");
  writeFile(lrcPath, "line one\nline two\n");

  for (const char* source : {"file", "plugin", "sidecar"}) {
    FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath),
                                         Json::string(source)));
    const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
    FP_CHECK_EQ(jsonString(reply["source"]), std::string(source));
  }

  // A recorded path with no recorded source keeps the null source: the DB
  // stores provenance separately and the core must not invent "sidecar".
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath)));
  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply["source"].isNull());
}

// ── sidecar fallback (Metadata.findSidecarLrc) ─────────────────────────────

FP_TEST(media_lrc_falls_back_to_sidecar_and_labels_it) {
  LrcFixture fixture("lrc_sidecar");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Artist/Album/Welcome Home.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string sidecar = fixture.libraryPath("Artist/Album/Welcome Home.lrc");
  writeFile(sidecar, "[00:01.00]hello");

  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isObject());
  FP_CHECK_EQ(jsonString(reply["path"]), sidecar);
  // Found on disk and never recorded in the DB -> a file baseline.
  FP_CHECK_EQ(jsonString(reply["source"]), std::string("sidecar"));
  FP_CHECK_EQ(jsonString(reply["content"]), std::string("utf8:[00:01.00]hello"));
}

FP_TEST(media_lrc_sidecar_outside_library_is_not_read) {
  LrcFixture fixture("lrc_sidecar_outside");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  // The row points outside the library; findSidecarLrc would find the sibling
  // file, but the policy rejects the read.
  const std::string audioPath = fixture.root + "/outside/Song.mp3";
  writeFile(audioPath, "audio");
  writeFile(fixture.root + "/outside/Song.lrc", "outside lyrics");
  const int64_t id = fixture.insertTrack(audioPath);

  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isNull());
  FP_CHECK_EQ(decoder.calls, 0);
}

FP_TEST(media_lrc_recorded_missing_file_does_not_fall_back) {
  LrcFixture fixture("lrc_missing");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Artist/Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  // A sidecar exists, but a recorded path that no longer exists must stay the
  // final answer: the Swift handler only discovered the sidecar when lrc_path
  // was nil.
  const std::string sidecar = fixture.libraryPath("Artist/Album/Song.lrc");
  writeFile(sidecar, "sidecar");
  FP_CHECK(fixture.library.setTrackLrc(
      id, Json::string(fixture.libraryPath("Artist/Album/gone.lrc")),
      Json::string("plugin")));

  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isNull());
  FP_CHECK_EQ(decoder.calls, 0);
}

// ── rejection paths ────────────────────────────────────────────────────────

FP_TEST(media_lrc_recorded_path_outside_library_is_null) {
  LrcFixture fixture("lrc_outside");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Artist/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string outside = fixture.root + "/outside/lyrics.lrc";
  writeFile(outside, "outside lyrics");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(outside),
                                       Json::string("plugin")));

  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isNull());
  FP_CHECK_EQ(decoder.calls, 0);
}

FP_TEST(media_lrc_without_decoder_is_null) {
  LrcFixture fixture("lrc_nocodec");
  HostServices services;  // zeroed table: the host adopted no decoder yet
  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string lrcPath = fixture.libraryPath("Album/Song.lrc");
  writeFile(lrcPath, "lyrics");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath),
                                       Json::string("file")));

  FP_CHECK(fmedia::getLrc(fixture.library, fixture.policy(), id).isNull());
}

FP_TEST(media_lrc_decoder_failure_is_null) {
  LrcFixture fixture("lrc_decode_fail");
  HostServices services;
  FakeDecoder decoder;
  decoder.fail = true;
  services.installTextDecoder(&decoder);

  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string lrcPath = fixture.libraryPath("Album/Song.lrc");
  writeFile(lrcPath, Bytes("\xFF\xFE\x00", 3));
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath),
                                       Json::string("file")));

  FP_CHECK(fmedia::getLrc(fixture.library, fixture.policy(), id).isNull());
  FP_CHECK_EQ(decoder.calls, 1);
}

FP_TEST(media_lrc_empty_file_decodes_to_empty_content) {
  LrcFixture fixture("lrc_empty");
  HostServices services;  // no decoder needed for a zero-byte file
  const std::string audioPath = fixture.libraryPath("Album/Song.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  const std::string lrcPath = fixture.libraryPath("Album/Song.lrc");
  writeFile(lrcPath, "");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(lrcPath),
                                       Json::string("file")));

  // Swift's String(data: Data(), .utf8) produced "" rather than nil, so the
  // reply is a real object with empty content (not JSON null).
  const Json reply = fmedia::getLrc(fixture.library, fixture.policy(), id);
  FP_CHECK(reply.isObject());
  FP_CHECK_EQ(jsonString(reply["content"]), std::string());
  FP_CHECK_EQ(jsonString(reply["path"]), lrcPath);
}

FP_TEST(media_lrc_unknown_track_or_no_lyrics_is_null) {
  LrcFixture fixture("lrc_unknown");
  HostServices services;
  FakeDecoder decoder;
  services.installTextDecoder(&decoder);

  FP_CHECK(fmedia::getLrc(fixture.library, fixture.policy(), 0).isNull());
  FP_CHECK(fmedia::getLrc(fixture.library, fixture.policy(), 999).isNull());

  // A track with no recorded lyrics and no sidecar.
  const std::string audioPath = fixture.libraryPath("Album/Plain.mp3");
  writeFile(audioPath, "audio");
  const int64_t id = fixture.insertTrack(audioPath);
  FP_CHECK(fmedia::getLrc(fixture.library, fixture.policy(), id).isNull());
  FP_CHECK_EQ(decoder.calls, 0);
}
