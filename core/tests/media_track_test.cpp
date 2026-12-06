// FreePlayer core — reset-from-file and lyrics-file helper tests.
//
// Ports FPBridge+Tracks.swift:86-147 (resetTrackFromFile) and
// FPBridge+Media.swift:62-95 (setLrc / saveLrcContent / removeLrc).

#include <cmath>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/media.hpp"
#include "fp/meta.hpp"
#include "fp/paths.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
namespace fmedia = fp::media;
using fp::Json;

namespace {

using Bytes = std::string;

// ── synthetic audio fixtures (FLAC: tags + picture + lyrics in one file) ───

Bytes rep(char value, size_t count) { return Bytes(count, value); }
Bytes be16(uint32_t v) {
  Bytes out(2, '\0');
  out[0] = static_cast<char>((v >> 8) & 0xff);
  out[1] = static_cast<char>(v & 0xff);
  return out;
}
Bytes be32(uint32_t v) {
  Bytes out(4, '\0');
  out[0] = static_cast<char>((v >> 24) & 0xff);
  out[1] = static_cast<char>((v >> 16) & 0xff);
  out[2] = static_cast<char>((v >> 8) & 0xff);
  out[3] = static_cast<char>(v & 0xff);
  return out;
}
Bytes be64(uint64_t v) {
  Bytes out = be32(static_cast<uint32_t>(v >> 32));
  out += be32(static_cast<uint32_t>(v & 0xFFFFFFFFu));
  return out;
}
Bytes le16(uint32_t v) {
  Bytes out(2, '\0');
  out[0] = static_cast<char>(v & 0xff);
  out[1] = static_cast<char>((v >> 8) & 0xff);
  return out;
}
Bytes le32(uint32_t v) {
  Bytes out(4, '\0');
  out[0] = static_cast<char>(v & 0xff);
  out[1] = static_cast<char>((v >> 8) & 0xff);
  out[2] = static_cast<char>((v >> 16) & 0xff);
  out[3] = static_cast<char>((v >> 24) & 0xff);
  return out;
}
Bytes vorbisBody(const std::vector<std::string>& comments) {
  const std::string vendor = "fp-test";
  Bytes out = le32(static_cast<uint32_t>(vendor.size())) + vendor;
  out += le32(static_cast<uint32_t>(comments.size()));
  for (const std::string& comment : comments) {
    out += le32(static_cast<uint32_t>(comment.size()));
    out += comment;
  }
  return out;
}
Bytes flacBlocks(const std::vector<std::pair<int, Bytes>>& blocks) {
  Bytes out = "fLaC";
  for (size_t i = 0; i < blocks.size(); ++i) {
    const bool last = i + 1 == blocks.size();
    const size_t length = blocks[i].second.size();
    out.push_back(static_cast<char>(blocks[i].first | (last ? 0x80 : 0x00)));
    out.push_back(static_cast<char>((length >> 16) & 0xff));
    out.push_back(static_cast<char>((length >> 8) & 0xff));
    out.push_back(static_cast<char>(length & 0xff));
    out += blocks[i].second;
  }
  return out;
}
Bytes flacStreamInfoBody(uint32_t sampleRate, int channels, int bits,
                         uint64_t totalSamples) {
  Bytes out = be16(4096) + be16(4096) + Bytes(6, '\0');
  const uint64_t packed =
      (static_cast<uint64_t>(sampleRate) << 44) |
      ((static_cast<uint64_t>(channels - 1) & 0x7) << 41) |
      ((static_cast<uint64_t>(bits - 1) & 0x1F) << 36) |
      (totalSamples & 0xFFFFFFFFFULL);
  out += be64(packed);
  return out;
}
Bytes flacPictureBody(int type, const std::string& mime, const Bytes& image) {
  Bytes out = be32(static_cast<uint32_t>(type));
  out += be32(static_cast<uint32_t>(mime.size())) + mime;
  out += be32(0);
  out += be32(16) + be32(16) + be32(24) + be32(0);
  out += be32(static_cast<uint32_t>(image.size())) + image;
  return out;
}
Bytes taggedFlac(const std::string& title, const std::string& artist,
                 const std::string& album, const std::string& genre,
                 const std::string& lyrics, const Bytes& artwork) {
  std::vector<std::string> comments;
  comments.push_back("TITLE=" + title);
  comments.push_back("ARTIST=" + artist);
  comments.push_back("ALBUM=" + album);
  comments.push_back("GENRE=" + genre);
  comments.push_back("DATE=2011-09-01");
  comments.push_back("TRACKNUMBER=4");
  comments.push_back("DISCNUMBER=2");
  if (!lyrics.empty()) comments.push_back("LYRICS=" + lyrics);
  std::vector<std::pair<int, Bytes>> blocks;
  blocks.push_back({0, flacStreamInfoBody(48000, 2, 24, 96000)});
  blocks.push_back({4, vorbisBody(comments)});
  if (!artwork.empty()) {
    blocks.push_back({6, flacPictureBody(3, "image/jpeg", artwork)});
  }
  return flacBlocks(blocks);
}
Bytes wavFile(uint32_t sampleRate, uint16_t channels, uint16_t bits,
              uint32_t dataBytes) {
  const uint32_t blockAlign = static_cast<uint32_t>(channels) * (bits / 8);
  const uint32_t byteRate = sampleRate * blockAlign;
  Bytes fmt = "fmt ";
  fmt += le32(16);
  fmt += le16(1) + le16(channels) + le32(sampleRate) + le32(byteRate) +
         le16(blockAlign) + le16(bits);
  Bytes data = "data";
  data += le32(dataBytes);
  data += Bytes(dataBytes, '\0');
  Bytes out = "RIFF";
  out += le32(static_cast<uint32_t>(4 + fmt.size() + data.size()));
  out += "WAVE";
  out += fmt;
  out += data;
  return out;
}

// ── filesystem/library helpers ─────────────────────────────────────────────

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

struct MediaFixture {
  std::string root;
  std::string libraryDir;
  fp::Library library;

  explicit MediaFixture(const std::string& tag) {
    root = fptest::tempDir(tag);
    libraryDir = fptest::joinNative(root, "library");
    std::error_code ec;
    fs::create_directories(libraryDir, ec);
    std::string error;
    FP_CHECK(library.openConfig(fptest::joinNative(root, "config.db"), &error));
    FP_CHECK(library.switchTracks(libraryDir, &error));
  }
  ~MediaFixture() {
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

  /// Insert a row whose path is OUTSIDE the library directly through SQL. Since
  /// D6 the Library write path only stores library-relative paths, so a
  /// tampered tracks.db row (the case these tests exercise) can only be seeded
  /// raw; reads then treat the legacy absolute value as missing.
  int64_t insertOutsideTrack(const std::string& filePath) {
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(library.tracksPath(), &error));
    auto stmt = raw.prepare(
        "INSERT INTO tracks (title, file_path, file_name) VALUES ('Old Title', ?, ?)",
        &error);
    FP_CHECK(stmt != nullptr);
    stmt->bind(1, filePath).bind(2, fs::path(filePath).filename().string());
    FP_CHECK(stmt->run(&error));
    const int64_t id = raw.lastInsertRowid();
    raw.close();
    return id;
  }

  /// A pre-existing row the reset flow will overwrite (the Swift tests seeded
  /// rows through insertTrack too).
  int64_t insertTrack(const std::string& filePath) {
    if (!fptest::isUnder(libraryDir, filePath)) return insertOutsideTrack(filePath);
    Json row = Json::object();
    row.set("title", Json::string("Old Title"));
    row.set("artist", Json::string("Old Artist"));
    row.set("album", Json::string("Old Album"));
    row.set("genre", Json::string("Old Genre"));
    row.set("year", Json::integer(1999));
    row.set("track_number", Json::integer(9));
    row.set("disc_number", Json::integer(3));
    row.set("duration", Json::real(1.0));
    row.set("file_path", Json::string(filePath));
    row.set("file_name", Json::string(fs::path(filePath).filename().string()));
    row.set("file_format", Json::string("flac"));
    row.set("file_size", Json::integer(1));
    row.set("meta_source", Json::string("user"));
    bool inserted = false;
    FP_CHECK(library.upsertTrack(row, &inserted));
    const int64_t id = library.trackIdByPath(filePath);
    FP_CHECK(id > 0);
    return id;
  }
  Json row(int64_t id) { return library.getTrack(id); }
};

}  // namespace

// ── resetTrackFromFile: rejection paths ────────────────────────────────────

FP_TEST(media_reset_missing_or_invalid_track_is_rejected) {
  MediaFixture fixture("reset_missing");
  for (int64_t id : {static_cast<int64_t>(0), static_cast<int64_t>(-3),
                     static_cast<int64_t>(999)}) {
    const Json reply = fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
    FP_CHECK_EQ(reply.getBool("success"), false);
    FP_CHECK_EQ(jsonString(reply["error"]), std::string("track not found"));
  }
}

FP_TEST(media_reset_outside_library_is_rejected) {
  MediaFixture fixture("reset_outside");
  // The file exists and even parses, but the row's path is outside the
  // library, so the host must not re-read it (FPBridge+Tracks.swift:86-92).
  const std::string outside = fixture.root + "/outside/song.flac";
  writeFile(outside, taggedFlac("Outside", "A", "B", "Rock", "", ""));
  const int64_t id = fixture.insertTrack(outside);

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK_EQ(jsonString(reply["error"]), std::string("track not found"));
  // Nothing was touched.
  FP_CHECK_EQ(jsonString(fixture.row(id)["title"]), std::string("Old Title"));
}

FP_TEST(media_reset_unreadable_audio_is_rejected) {
  MediaFixture fixture("reset_unreadable");
  const std::string path = fixture.libraryPath("Artist/Album/broken.flac");
  writeFile(path, rep('\x5A', 512));
  const int64_t id = fixture.insertTrack(path);

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK_EQ(jsonString(reply["error"]), std::string("unreadable audio file"));
}

// ── resetTrackFromFile: the happy path ─────────────────────────────────────

FP_TEST(media_reset_reapplies_tags_cover_and_lyrics) {
  MediaFixture fixture("reset_full");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + rep('\x66', 20);
  const std::string path = fixture.libraryPath("Artist/Album/Song.flac");
  writeFile(path, taggedFlac("File Title", "File Artist", "File Album", "Jazz",
                            "embedded lyrics", artwork));
  const int64_t id = fixture.insertTrack(path);
  // A plugin cover/lyrics the reset must replace (both files exist on disk).
  const std::string pluginCover = fixture.libraryPath("Artist/Album/plugin-cover.jpg");
  writeFile(pluginCover, "plugin cover");
  FP_CHECK(fixture.library.setTrackCover(id, Json::string(pluginCover),
                                         Json::string("plugin")));
  const std::string slot = fixture.policy().autoLrcPath(path, id);
  writeFile(slot, "stale plugin lyrics");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(slot), Json::string("plugin")));

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), true);
  FP_CHECK_EQ(jsonString(reply["meta_source"]), std::string("file"));
  FP_CHECK_EQ(jsonString(reply["cover_source"]), std::string("file"));
  FP_CHECK_EQ(jsonString(reply["lyrics_source"]), std::string("file"));

  const Json row = fixture.row(id);
  FP_CHECK_EQ(jsonString(row["title"]), std::string("File Title"));
  FP_CHECK_EQ(jsonString(row["artist"]), std::string("File Artist"));
  FP_CHECK_EQ(jsonString(row["album"]), std::string("File Album"));
  FP_CHECK_EQ(jsonString(row["genre"]), std::string("Jazz"));
  FP_CHECK_EQ(row["year"].asInt64(), static_cast<int64_t>(2011));
  FP_CHECK_EQ(row["track_number"].asInt64(), static_cast<int64_t>(4));
  FP_CHECK_EQ(row["disc_number"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(jsonString(row["meta_source"]), std::string("file"));

  // Embedded artwork replaces the stored cover at the album's shared path.
  const std::string coverPath = fixture.libraryPath("Artist/Album/.covers/cover.jpg");
  FP_CHECK_EQ(jsonString(row["cover_path"]), coverPath);
  FP_CHECK_EQ(jsonString(row["cover_source"]), std::string("file"));
  FP_CHECK_EQ(readFile(coverPath), artwork);

  // Embedded lyrics are written into the host's slot and recorded as "file".
  FP_CHECK_EQ(jsonString(row["lrc_path"]), slot);
  FP_CHECK_EQ(jsonString(row["lyrics_source"]), std::string("file"));
  FP_CHECK_EQ(readFile(slot), std::string("embedded lyrics"));
}

FP_TEST(media_reset_without_tags_clears_cover_and_stale_lyrics) {
  MediaFixture fixture("reset_bare");
  const std::string path = fixture.libraryPath("Unknown Artist/Unknown Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);
  // Record a cover and lyrics an online backend produced earlier.
  const std::string coverPath = fixture.libraryPath("Unknown Artist/Unknown Album/.covers/cover.jpg");
  writeFile(coverPath, "online cover");
  FP_CHECK(fixture.library.setTrackCover(id, Json::string(coverPath),
                                         Json::string("plugin")));
  const std::string slot = fixture.policy().autoLrcPath(path, id);
  writeFile(slot, "online lyrics");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(slot), Json::string("plugin")));

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), true);
  FP_CHECK_EQ(jsonString(reply["meta_source"]), std::string("filename"));
  FP_CHECK(reply["cover_source"].isNull());
  FP_CHECK(reply["lyrics_source"].isNull());

  const Json row = fixture.row(id);
  FP_CHECK_EQ(jsonString(row["title"]), std::string("Song"));
  FP_CHECK_EQ(jsonString(row["artist"]), std::string("Unknown Artist"));
  FP_CHECK_EQ(jsonString(row["album"]), std::string("Unknown Album"));
  FP_CHECK(row["genre"].isNull());
  FP_CHECK(row["year"].isNull());
  FP_CHECK(row["track_number"].isNull());
  FP_CHECK(row["disc_number"].isNull());
  FP_CHECK(row["cover_path"].isNull());
  FP_CHECK(row["cover_source"].isNull());
  FP_CHECK(row["lrc_path"].isNull());
  FP_CHECK(row["lyrics_source"].isNull());
  // The stale host slot is deleted so the next fetch starts from a clean
  // baseline; a plugin cover file is left alone (only the reference is cleared).
  FP_CHECK(!fs::exists(slot));
  FP_CHECK(fs::exists(coverPath));
}

FP_TEST(media_reset_sidecar_lyrics_win_over_embedded) {
  MediaFixture fixture("reset_sidecar");
  const std::string albumDir = fixture.libraryPath("Artist/Album");
  const std::string path = fptest::joinNative(albumDir, "Song.flac");
  writeFile(path, taggedFlac("Title", "Artist", "Album", "Rock",
                             "embedded lyrics", ""));
  const std::string sidecar = fptest::joinNative(albumDir, "Song.lrc");
  writeFile(sidecar, "sidecar lyrics");
  const int64_t id = fixture.insertTrack(path);
  const std::string slot = fixture.policy().autoLrcPath(path, id);
  writeFile(slot, "stale lyrics");
  FP_CHECK(fixture.library.setTrackLrc(id, Json::string(slot), Json::string("plugin")));

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), true);
  FP_CHECK_EQ(jsonString(reply["lyrics_source"]), std::string("sidecar"));
  const Json row = fixture.row(id);
  FP_CHECK_EQ(jsonString(row["lrc_path"]), sidecar);
  FP_CHECK_EQ(jsonString(row["lyrics_source"]), std::string("sidecar"));
  FP_CHECK_EQ(readFile(sidecar), std::string("sidecar lyrics"));
}

FP_TEST(media_reset_cover_write_failure_clears_reference) {
  MediaFixture fixture("reset_cover_fail");
  const std::string path = fixture.libraryPath("Artist/Album/Song.flac");
  writeFile(path, taggedFlac("Title", "Artist", "Album", "Rock", "",
                             Bytes("\xFF\xD8\xFF\xE0", 4)));
  const int64_t id = fixture.insertTrack(path);
  // A non-empty directory where cover.jpg belongs makes the atomic write fail.
  writeFile(fixture.libraryPath("Artist/Album/.covers/cover.jpg/blocker"), "x");
  const std::string pluginCover = fixture.libraryPath("Artist/Album/plugin.jpg");
  writeFile(pluginCover, "plugin");
  FP_CHECK(fixture.library.setTrackCover(id, Json::string(pluginCover),
                                         Json::string("plugin")));

  const Json reply =
      fmedia::resetTrackFromFile(fixture.library, fixture.policy(), id);
  FP_CHECK_EQ(reply.getBool("success"), true);
  FP_CHECK(reply["cover_source"].isNull());
  FP_CHECK(fixture.row(id)["cover_path"].isNull());
}

// ── saveLrcContent ─────────────────────────────────────────────────────────

FP_TEST(media_save_lrc_content_happy_path) {
  MediaFixture fixture("lrc_save");
  const std::string path = fixture.libraryPath("Artist/Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);

  const Json reply = fmedia::saveLrcContent(fixture.library, fixture.policy(), id,
                                            "[00:01.00] line one\n[00:02.00] line two");
  FP_CHECK_EQ(reply.getBool("success"), true);
  const std::string expected = fixture.policy().autoLrcPath(path, id);
  FP_CHECK_EQ(jsonString(reply["lrcPath"]), expected);
  FP_CHECK_EQ(readFile(expected), std::string("[00:01.00] line one\n[00:02.00] line two"));
  const Json row = fixture.row(id);
  FP_CHECK_EQ(jsonString(row["lrc_path"]), expected);
  // A plugin/online backend wrote it, so the source records that.
  FP_CHECK_EQ(jsonString(row["lyrics_source"]), std::string("plugin"));
}

FP_TEST(media_save_lrc_content_rejects_bad_input) {
  MediaFixture fixture("lrc_save_bad");
  const std::string path = fixture.libraryPath("Artist/Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);

  // Empty content (the Swift handler's guard).
  Json reply = fmedia::saveLrcContent(fixture.library, fixture.policy(), id, "");
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK(!fs::exists(fixture.policy().autoLrcPath(path, id)));
  // Unknown / non-positive track ids.
  reply = fmedia::saveLrcContent(fixture.library, fixture.policy(), 0, "x");
  FP_CHECK_EQ(reply.getBool("success"), false);
  reply = fmedia::saveLrcContent(fixture.library, fixture.policy(), 999, "x");
  FP_CHECK_EQ(reply.getBool("success"), false);
  // Nothing was recorded.
  FP_CHECK(fixture.library.trackLrc(id).isNull());
}

FP_TEST(media_save_lrc_content_outside_library_is_rejected) {
  MediaFixture fixture("lrc_save_outside");
  const std::string outside = fixture.root + "/outside/song.wav";
  writeFile(outside, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(outside);

  const Json reply =
      fmedia::saveLrcContent(fixture.library, fixture.policy(), id, "lyrics");
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK(fixture.library.trackLrc(id).isNull());
  FP_CHECK(!fs::exists(fixture.root + "/outside/song." + std::to_string(id) + ".lrc"));
}

FP_TEST(media_save_lrc_content_write_failure_is_rejected) {
  MediaFixture fixture("lrc_save_fail");
  const std::string path = fixture.libraryPath("Artist/Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);
  // A non-empty directory at the slot makes the atomic write fail.
  writeFile(fixture.policy().autoLrcPath(path, id) + "/blocker", "x");

  const Json reply =
      fmedia::saveLrcContent(fixture.library, fixture.policy(), id, "lyrics");
  FP_CHECK_EQ(reply.getBool("success"), false);
  FP_CHECK(fixture.library.trackLrc(id).isNull());
}

// ── setLrcPath / removeLrc ─────────────────────────────────────────────────

FP_TEST(media_set_lrc_path_validates_library) {
  MediaFixture fixture("lrc_set");
  const std::string path = fixture.libraryPath("Artist/Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);
  const std::string outside = fixture.root + "/outside/song.lrc";
  writeFile(outside, "outside lyrics");

  FP_CHECK(!fmedia::setLrcPath(fixture.library, fixture.policy(), id, outside));
  FP_CHECK(fixture.library.trackLrc(id).isNull());

  const std::string inside = fixture.libraryPath("Artist/Album/Song.lrc");
  writeFile(inside, "sidecar lyrics");
  FP_CHECK(fmedia::setLrcPath(fixture.library, fixture.policy(), id, inside));
  FP_CHECK_EQ(jsonString(fixture.library.trackLrc(id)), inside);
  FP_CHECK_EQ(jsonString(fixture.library.trackLyricsSource(id)),
              std::string("sidecar"));
  // Like the Swift handler, the track id is not pre-checked: the UPDATE
  // succeeds even when no row matches, and no row appears out of nowhere.
  FP_CHECK(fmedia::setLrcPath(fixture.library, fixture.policy(), 999, inside));
  FP_CHECK_EQ(fixture.library.trackCount(), static_cast<int64_t>(1));
}

FP_TEST(media_remove_lrc_clears_reference) {
  MediaFixture fixture("lrc_remove");
  const std::string path = fixture.libraryPath("Artist/Album/Song.wav");
  writeFile(path, wavFile(8000, 1, 16, 800));
  const int64_t id = fixture.insertTrack(path);
  const std::string inside = fixture.libraryPath("Artist/Album/Song.lrc");
  writeFile(inside, "sidecar lyrics");
  FP_CHECK(fmedia::setLrcPath(fixture.library, fixture.policy(), id, inside));

  FP_CHECK(fmedia::removeLrc(fixture.library, id));
  FP_CHECK(fixture.library.trackLrc(id).isNull());
  FP_CHECK(fixture.library.trackLyricsSource(id).isNull());
  // The file itself is not deleted here (the Swift removeLrc only clears the
  // reference; the reset flow is the one that removes stale slots).
  FP_CHECK(fs::exists(inside));
}
