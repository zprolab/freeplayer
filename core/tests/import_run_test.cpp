// FreePlayer core — end-to-end import pipeline tests.
//
// Ports shell/Tests/UnitTests/ImportRunImportTests.swift (copy/symlink modes,
// idempotent re-import) and the ImportPipeline.swift semantics the Swift tests
// did not cover: album-dir containment, collision handling, per-file error
// accounting, the 50-row batch boundary with its rollback accounting, and the
// lyrics baseline (sidecar vs embedded).

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

#include "fp/db.hpp"  // sqlite3 C API for the batch-rollback trigger
#include "fp/import.hpp"
#include "fp/library.hpp"
#include "fp/meta.hpp"
#include "fp/paths.hpp"
#include "fp/platform.hpp"
#include "test_util.hpp"

namespace fs = std::filesystem;
namespace fimport = fp::import;

namespace {

using Bytes = std::string;

// ── synthetic audio fixtures ───────────────────────────────────────────────
// FLAC is the cheapest container the core parses completely: streaminfo gives
// duration/sample rate, the Vorbis comment carries every tag the import row
// needs (title/artist/album/genre/date/track/disc/lyrics) and a PICTURE block
// carries artwork. WAV covers the untagged/filename-fallback case.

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

struct FlacTags {
  std::string title, artist, album, genre, date, lyrics;
  int track = 0;
  int disc = 0;
  Bytes artwork;
};

/// A 2 second 48 kHz stereo FLAC with the requested tags (empty tags omitted).
Bytes flacFile(const FlacTags& tags) {
  std::vector<std::string> comments;
  auto add = [&comments](const char* key, const std::string& value) {
    if (!value.empty()) comments.push_back(std::string(key) + "=" + value);
  };
  add("TITLE", tags.title);
  add("ARTIST", tags.artist);
  add("ALBUM", tags.album);
  add("GENRE", tags.genre);
  add("DATE", tags.date);
  if (tags.track > 0) comments.push_back("TRACKNUMBER=" + std::to_string(tags.track));
  if (tags.disc > 0) comments.push_back("DISCNUMBER=" + std::to_string(tags.disc));
  add("LYRICS", tags.lyrics);
  std::vector<std::pair<int, Bytes>> blocks;
  blocks.push_back({0, flacStreamInfoBody(48000, 2, 24, 96000)});  // 2 s
  blocks.push_back({4, vorbisBody(comments)});
  if (!tags.artwork.empty()) {
    blocks.push_back({6, flacPictureBody(3, "image/jpeg", tags.artwork)});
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

std::string jsonString(const fp::Json& value) {
  return value.isString() ? value.asString() : std::string();
}

bool near(double actual, double expected, double epsilon = 1e-6) {
  return std::fabs(actual - expected) <= epsilon;
}

/// One temp root with a config DB, a library DB and a separate source dir —
/// the Swift ImportRunImportTests.setUp shape.
struct ImportFixture {
  std::string root;
  std::string libraryDir;
  std::string sourceDir;
  fp::Library library;

  explicit ImportFixture(const std::string& tag) {
    root = fptest::tempDir(tag);
    libraryDir = fptest::joinNative(root, "library");
    sourceDir = fptest::joinNative(root, "source");
    std::error_code ec;
    fs::create_directories(libraryDir, ec);
    fs::create_directories(sourceDir, ec);
    std::string error;
    FP_CHECK(library.openConfig(fptest::joinNative(root, "config.db"), &error));
    FP_CHECK(library.switchTracks(libraryDir, &error));
  }
  ~ImportFixture() {
    library.closeAll();
    fptest::removeDir(root);
  }

  fp::paths::LibraryPolicy policy() {
    fp::paths::LibraryPolicy value;
    value.libraryRoot = libraryDir;
    value.style = fptest::styleForPath(libraryDir);
    value.canonicalize = &fp::paths::canonicalizePosix;
    fp::Library* handle = &library;
    value.recordedSymlinkTarget = [handle](const std::string& path) {
      const fp::Json target = handle->symlinkTarget(path);
      return target.isString() ? target.asString() : std::string();
    };
    return value;
  }

  std::string source(const std::string& name) const {
    return fptest::joinNative(sourceDir, name);
  }
  std::string libraryPath(const std::string& relative) const {
    return fptest::joinNative(libraryDir, relative);
  }
  std::string writeSource(const std::string& name, const Bytes& bytes) {
    return writeFile(source(name), bytes);
  }
  fp::Json run(const std::vector<std::string>& files,
               const std::string& mode = "copy") {
    return fimport::runImport(library, policy(), files, libraryDir, mode);
  }
  fp::Json runWith(const fp::paths::LibraryPolicy& policyValue,
                   const std::vector<std::string>& files,
                   const std::string& mode = "copy") {
    return fimport::runImport(library, policyValue, files, libraryDir, mode);
  }
  fp::Json trackRow(const std::string& filePath) {
    const int64_t id = library.trackIdByPath(filePath);
    return id > 0 ? library.getTrack(id) : fp::Json();
  }
};

const fp::Json* findError(const fp::Json& result, const std::string& file) {
  for (const fp::Json& entry : result["errors"].elements()) {
    if (jsonString(entry["file"]) == file) return &entry;
  }
  return nullptr;
}

bool hasError(const fp::Json& result, const std::string& file,
              const std::string& text) {
  const fp::Json* entry = findError(result, file);
  return entry != nullptr && jsonString((*entry)["error"]) == text;
}

int64_t countTracks(ImportFixture& fixture) {
  return fixture.library.trackCount();
}

void execSql(const std::string& databasePath, const std::string& sql) {
  sqlite3* handle = nullptr;
  FP_CHECK_EQ(sqlite3_open_v2(databasePath.c_str(), &handle, SQLITE_OPEN_READWRITE,
                              nullptr),
              SQLITE_OK);
  char* message = nullptr;
  const int code = sqlite3_exec(handle, sql.c_str(), nullptr, nullptr, &message);
  if (message != nullptr) sqlite3_free(message);
  sqlite3_close(handle);
  FP_CHECK_EQ(code, SQLITE_OK);
}

}  // namespace

// ── copy mode happy path ───────────────────────────────────────────────────

FP_TEST(import_run_copy_mode_happy_path) {
  ImportFixture fixture("run_copy");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + rep('\x33', 24);
  FlacTags tags;
  tags.title = "Tagged Title";
  tags.artist = "Artist";
  tags.album = "Album";
  tags.genre = "Rock";
  tags.date = "2011-09-01";
  tags.track = 4;
  tags.disc = 2;
  tags.lyrics = "line one\nline two";
  tags.artwork = artwork;
  const Bytes flac = flacFile(tags);
  const std::string flacSource = fixture.writeSource("Song.flac", flac);
  const Bytes wav = wavFile(8000, 1, 16, 1600);
  const std::string wavSource = fixture.writeSource("Bare.wav", wav);

  const fp::Json result = fixture.run({flacSource, wavSource});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(2));
  FP_CHECK_EQ(result.getInt64("skipped"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(2));

  // ── tagged FLAC: <lib>/Artist/Album/Song.flac + metadata columns ──
  const std::string flacTarget = fixture.libraryPath("Artist/Album/Song.flac");
  FP_CHECK(fs::exists(flacTarget));
  FP_CHECK_EQ(readFile(flacTarget), flac);

  const fp::Json row = fixture.trackRow(flacTarget);
  FP_CHECK(row.isObject());
  FP_CHECK_EQ(jsonString(row["title"]), std::string("Tagged Title"));
  FP_CHECK_EQ(jsonString(row["artist"]), std::string("Artist"));
  FP_CHECK_EQ(jsonString(row["album"]), std::string("Album"));
  FP_CHECK_EQ(jsonString(row["genre"]), std::string("Rock"));
  FP_CHECK_EQ(row["year"].asInt64(), static_cast<int64_t>(2011));
  FP_CHECK_EQ(row["track_number"].asInt64(), static_cast<int64_t>(4));
  FP_CHECK_EQ(row["disc_number"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(row["duration"].asDouble(), 2.0);
  FP_CHECK_EQ(row["sample_rate"].asInt64(), static_cast<int64_t>(48000));
  FP_CHECK_EQ(row["channels"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(row["file_size"].asInt64(), static_cast<int64_t>(flac.size()));
  FP_CHECK_EQ(jsonString(row["file_format"]), std::string("flac"));
  FP_CHECK_EQ(jsonString(row["meta_source"]), std::string("file"));

  // Cover: the album-shared .covers/cover.jpg, recorded as "file".
  const std::string coverPath = fixture.libraryPath("Artist/Album/.covers/cover.jpg");
  FP_CHECK_EQ(jsonString(row["cover_path"]), coverPath);
  FP_CHECK_EQ(jsonString(row["cover_source"]), std::string("file"));
  FP_CHECK_EQ(readFile(coverPath), artwork);

  // Lyrics baseline: embedded lyrics land in the host's <stem>.<id>.lrc slot.
  const int64_t flacId = fixture.library.trackIdByPath(flacTarget);
  FP_CHECK(flacId > 0);
  const std::string lrcPath = fixture.policy().autoLrcPath(flacTarget, flacId);
  FP_CHECK_EQ(jsonString(row["lrc_path"]), lrcPath);
  FP_CHECK_EQ(jsonString(row["lyrics_source"]), std::string("file"));
  FP_CHECK_EQ(readFile(lrcPath), std::string("line one\nline two"));

  // ── untagged WAV: database defaults + filename fallback ──
  const std::string wavTarget =
      fixture.libraryPath("Unknown Artist/Unknown Album/Bare.wav");
  FP_CHECK(fs::exists(wavTarget));
  const fp::Json wavRow = fixture.trackRow(wavTarget);
  FP_CHECK(wavRow.isObject());
  FP_CHECK_EQ(jsonString(wavRow["title"]), std::string("Bare"));
  FP_CHECK_EQ(jsonString(wavRow["artist"]), std::string("Unknown Artist"));
  FP_CHECK_EQ(jsonString(wavRow["album"]), std::string("Unknown Album"));
  FP_CHECK_EQ(jsonString(wavRow["meta_source"]), std::string("filename"));
  FP_CHECK(wavRow["genre"].isNull());
  FP_CHECK(wavRow["year"].isNull());
  FP_CHECK(wavRow["track_number"].isNull());
  FP_CHECK(wavRow["disc_number"].isNull());
  FP_CHECK(wavRow["cover_path"].isNull());
  FP_CHECK(wavRow["cover_source"].isNull());
  FP_CHECK(wavRow["lrc_path"].isNull());
  FP_CHECK(wavRow["lyrics_source"].isNull());
  FP_CHECK(!fs::exists(fixture.libraryPath("Unknown Artist/Unknown Album/.covers")));
  // TrackMeta.bitrate is bps; the tracks column (and the UI's kbps label) is
  // kbps, so the row must carry bps/1000 (docs/multi-platform-shell-plan.md:486).
  // This WAV's fmt chunk states a 16000 byte/s rate, i.e. 128000 bps, so the
  // row must carry 128 (the Swift pipeline's kbps column value).
  FP_CHECK_EQ(wavRow["duration"].asDouble(), 0.1);
  FP_CHECK_EQ(wavRow["bitrate"].asInt64(), static_cast<int64_t>(128));
}

// ── collision / re-import ──────────────────────────────────────────────────

FP_TEST(import_run_reimport_is_skipped_without_overwriting) {
  ImportFixture fixture("run_reimport");
  const std::string sourcePath =
      fixture.writeSource("Again.wav", wavFile(8000, 1, 16, 800));
  const fp::Json first = fixture.run({sourcePath});
  FP_CHECK_EQ(first.getInt64("imported"), static_cast<int64_t>(1));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(1));

  const std::string target = fixture.libraryPath("Unknown Artist/Unknown Album/Again.wav");
  writeFile(target, "user edited bytes");

  const fp::Json second = fixture.run({sourcePath});
  FP_CHECK_EQ(second.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(second.getInt64("skipped"), static_cast<int64_t>(1));
  FP_CHECK_EQ(second["errors"].size(), static_cast<size_t>(0));
  // An existing target is never overwritten and the row is still there once.
  FP_CHECK_EQ(readFile(target), std::string("user edited bytes"));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(1));
}

// ── per-file error accounting ──────────────────────────────────────────────

FP_TEST(import_run_non_audio_file_is_reported) {
  ImportFixture fixture("run_nonaudio");
  const std::string wavSource = fixture.writeSource("ok.wav", wavFile(8000, 1, 16, 800));
  const std::string textSource = fixture.writeSource("notes.txt", "hello");

  const fp::Json result = fixture.run({textSource, wavSource});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(1));
  FP_CHECK(hasError(result, textSource, "not an audio file"));
  FP_CHECK(!fs::exists(fixture.libraryPath("Unknown Artist/Unknown Album/notes.txt")));
}

FP_TEST(import_run_unreadable_audio_is_reported) {
  ImportFixture fixture("run_unreadable");
  const std::string garbage = fixture.writeSource("broken.wav", rep('\x5A', 512));

  const fp::Json result = fixture.run({garbage});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result.getInt64("skipped"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(1));
  FP_CHECK(hasError(result, garbage, "Unreadable audio file"));
  // Extraction failed before phase 2: nothing was created.
  FP_CHECK(!fs::exists(fixture.libraryPath("Unknown Artist")));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(0));
}

// ── album-dir containment ──────────────────────────────────────────────────

FP_TEST(import_run_unsafe_album_path_is_rejected) {
  ImportFixture fixture("run_unsafe");
  const std::string wavSource = fixture.writeSource("a.wav", wavFile(8000, 1, 16, 800));
  // The stored library and the containment policy disagree: the sanitized
  // album dir is lexically built from storedLibrary, so the policy must reject
  // it before any mkdir/copy (ImportPipeline.swift:127-133).
  fp::paths::LibraryPolicy other = fixture.policy();
  other.libraryRoot = fixture.root + "/elsewhere";

  const fp::Json result = fixture.runWith(other, {wavSource});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(1));
  FP_CHECK(hasError(result, wavSource, "unsafe album path"));
  FP_CHECK(!fs::exists(fixture.root + "/elsewhere"));
  FP_CHECK(!fs::exists(fixture.libraryPath("Unknown Artist")));
}

FP_TEST(import_run_dotdot_tags_stay_inside_library) {
  ImportFixture fixture("run_dotdot");
  FlacTags tags;
  tags.title = "Escaped";
  tags.artist = "../../escape";
  tags.album = "..";
  const std::string sourcePath = fixture.writeSource("Song.flac", flacFile(tags));

  const fp::Json result = fixture.run({sourcePath});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));
  // paths::sanitizeName: '/' -> '_', so "../../escape" -> ".._.._escape"; an
  // album of only dots has nothing left and falls back to "unknown". Neither
  // component can be ".." on disk (it is never its own path segment).
  const std::string target = fixture.libraryPath(".._.._escape/unknown/Song.flac");
  FP_CHECK(fs::exists(target));
  FP_CHECK(fixture.policy().isPathInLibrary(target));
  FP_CHECK_EQ(readFile(target), flacFile(tags));
  // No ".." escape anywhere: nothing was created outside the library root.
  FP_CHECK(!fs::exists(fixture.root + "/escape"));
  // The raw tag stays in the DB; only the directory name is sanitized.
  const fp::Json row = fixture.trackRow(target);
  FP_CHECK_EQ(jsonString(row["artist"]), std::string("../../escape"));
  FP_CHECK_EQ(jsonString(row["album"]), std::string(".."));
}

// ── cross-OS directory-name sanitizing (D6) ─────────────────────────────────
// A tag is attacker/user data, and a library on an external drive is created by
// macOS and opened on Windows. Every tag-derived directory segment must be a
// single portable component: a backslash must not survive (toStoredRelative()
// rewrites '\\' to '/', which would silently add a path level), ".." must not
// be a component, and Windows device names must not be creatable/ambiguous.

FP_TEST(import_run_sanitizes_cross_os_directory_names) {
  ImportFixture fixture("run_sanitize");

  FlacTags backslash;
  backslash.title = "Backslash";
  backslash.artist = "AC\\DC";
  backslash.album = "../evil";
  const std::string backslashSource =
      fixture.writeSource("Backslash.flac", flacFile(backslash));

  FlacTags reserved;
  reserved.title = "Reserved";
  reserved.artist = "CON";
  reserved.album = "NUL";
  const std::string reservedSource =
      fixture.writeSource("Reserved.flac", flacFile(reserved));

  const fp::Json result = fixture.run({backslashSource, reservedSource});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(2));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));

  // "AC\DC" -> "AC_DC" (one component), "../evil" -> ".._evil" (one component).
  const std::string backslashTarget = fixture.libraryPath("AC_DC/.._evil/Backslash.flac");
  FP_CHECK(fs::exists(backslashTarget));
  FP_CHECK(fixture.policy().isPathInLibrary(backslashTarget));
  FP_CHECK_EQ(readFile(backslashTarget), flacFile(backslash));
  // The raw values stay in the metadata columns; only the directory is clean.
  const fp::Json backslashRow = fixture.trackRow(backslashTarget);
  FP_CHECK_EQ(jsonString(backslashRow["artist"]), std::string("AC\\DC"));
  FP_CHECK_EQ(jsonString(backslashRow["album"]), std::string("../evil"));

  // Windows reserved device names are prefixed with '_' by sanitizeName().
  const std::string reservedTarget = fixture.libraryPath("_CON/_NUL/Reserved.flac");
  FP_CHECK(fs::exists(reservedTarget));
  FP_CHECK(fixture.policy().isPathInLibrary(reservedTarget));
  FP_CHECK_EQ(readFile(reservedTarget), flacFile(reserved));

  // Each created directory is exactly one component below its parent, and the
  // library root gained exactly the two sanitized artist directories.
  const std::string artistDir = fixture.libraryPath("AC_DC");
  FP_CHECK_EQ(fs::path(backslashTarget).parent_path().parent_path().string(), artistDir);
  FP_CHECK_EQ(fs::path(backslashTarget).parent_path().filename().string(),
              std::string(".._evil"));
  FP_CHECK_EQ(fs::path(backslashTarget).filename().string(), std::string("Backslash.flac"));

  // D6 round trip: the absolute path -> tracks.db relative form -> absolute
  // path. A surviving backslash would make the stored form gain a path level.
  const std::string stored = fp::paths::toStoredRelative(
      fixture.libraryDir, backslashTarget, fixture.policy().style);
  FP_CHECK_EQ(stored, std::string("AC_DC/.._evil/Backslash.flac"));
  FP_CHECK_EQ(fp::paths::fromStoredRelative(fixture.libraryDir, stored,
                                            fixture.policy().style),
              backslashTarget);
  // The library resolves the same track through both spellings, so the row was
  // written with the sanitized absolute path, not the raw tag.
  FP_CHECK(fixture.library.trackIdByPath(backslashTarget) > 0);
  FP_CHECK_EQ(jsonString(fixture.trackRow(backslashTarget)["file_path"]),
              backslashTarget);
}

// ── symlink mode ───────────────────────────────────────────────────────────

FP_TEST(import_run_symlink_mode_records_resolved_target) {
  ImportFixture fixture("run_symlink");
  FlacTags tags;
  tags.title = "Linked";
  tags.artist = "Artist";
  tags.album = "Album";
  tags.artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + rep('\x44', 8);
  const std::string sourcePath = fixture.writeSource("Song.flac", flacFile(tags));

  const fp::Json result = fixture.run({sourcePath}, "symlink");
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));

  const std::string target = fixture.libraryPath("Artist/Album/Song.flac");
  FP_CHECK(fp::platform::isSymlink(target));
  // S3e: the trust record holds the RESOLVED target, which is exactly what
  // LibraryPolicy re-checks (a link to another file must stay rejected).
  const fp::Json recorded = fixture.library.symlinkTarget(target);
  FP_CHECK(recorded.isString());
  FP_CHECK_EQ(jsonString(recorded), fp::platform::canonicalize(target));
  FP_CHECK(fixture.policy().isPathInLibrary(target));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(1));
  FP_CHECK(fixture.trackRow(target).isObject());
}

FP_TEST(import_run_symlink_mode_reimport_reuses_our_link) {
  ImportFixture fixture("run_symlink_again");
  const std::string sourcePath =
      fixture.writeSource("Again.wav", wavFile(8000, 1, 16, 800));
  const fp::Json first = fixture.run({sourcePath}, "symlink");
  FP_CHECK_EQ(first.getInt64("imported"), static_cast<int64_t>(1));

  const fp::Json second = fixture.run({sourcePath}, "symlink");
  FP_CHECK_EQ(second.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(second.getInt64("skipped"), static_cast<int64_t>(1));
  FP_CHECK_EQ(second["errors"].size(), static_cast<size_t>(0));
  // Re-importing after a database reset must be able to recover our own links.
  const std::string target =
      fixture.libraryPath("Unknown Artist/Unknown Album/Again.wav");
  FP_CHECK(fp::platform::isSymlink(target));
  FP_CHECK_EQ(jsonString(fixture.library.symlinkTarget(target)),
              fp::platform::canonicalize(target));
}

FP_TEST(import_run_tampered_symlink_is_an_error) {
  ImportFixture fixture("run_tamper");
  const std::string sourcePath =
      fixture.writeSource("Song.wav", wavFile(8000, 1, 16, 800));
  const std::string target =
      fixture.libraryPath("Unknown Artist/Unknown Album/Song.wav");
  const std::string planted = fixture.libraryPath("Unknown Artist/planted.wav");
  std::error_code ec;
  fs::create_directories(fs::path(target).parent_path(), ec);
  FP_CHECK(!ec);
  writeFile(planted, "different file");
  fs::create_symlink(planted, target, ec);
  FP_CHECK(!ec);

  const fp::Json result = fixture.run({sourcePath}, "symlink");
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result.getInt64("skipped"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(1));
  FP_CHECK(hasError(result, sourcePath,
                    "existing symlink points to a different file"));
  // The planted link is untouched and no row was written.
  FP_CHECK_EQ(readFile(fp::platform::symlinkTarget(target)), std::string("different file"));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(0));
}

FP_TEST(import_run_copy_mode_of_symlinked_source_records_link) {
  ImportFixture fixture("run_copy_link");
  FlacTags tags;
  tags.title = "Real";
  tags.artist = "Artist";
  tags.album = "Album";
  const std::string realPath = fixture.writeSource("real.flac", flacFile(tags));
  std::error_code ec;
  const std::string linkPath = fixture.source("link.flac");
  fs::create_symlink(realPath, linkPath, ec);  // absolute link target
  FP_CHECK(!ec);

  // FileManager.copyItem copies the LINK, so the library entry is a symlink and
  // S3e records its resolved target (ImportPipeline.swift:162-187).
  const fp::Json result = fixture.run({linkPath}, "copy");
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));
  const std::string target = fixture.libraryPath("Artist/Album/link.flac");
  FP_CHECK(fp::platform::isSymlink(target));
  FP_CHECK_EQ(jsonString(fixture.library.symlinkTarget(target)),
              fp::platform::canonicalize(realPath));
  FP_CHECK(fixture.policy().isPathInLibrary(target));
  // The trust record is what makes the policy accept an outside-the-library
  // target: without the lookup the path resolves outside the root.
  fp::paths::LibraryPolicy bare = fixture.policy();
  bare.recordedSymlinkTarget = nullptr;
  FP_CHECK(!bare.isPathInLibrary(target));
}

// ── batching ───────────────────────────────────────────────────────────────

FP_TEST(import_run_batches_large_imports) {
  ImportFixture fixture("run_batches");
  std::vector<std::string> files;
  for (int i = 0; i < 51; ++i) {
    char name[32];
    std::snprintf(name, sizeof(name), "bulk%02d.wav", i);
    files.push_back(fixture.writeSource(name, wavFile(8000, 1, 16, 400)));
  }
  const fp::Json result = fixture.run(files);
  // 51 rows = one full 50-row batch plus a second batch; both must commit.
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(51));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(51));
}

FP_TEST(import_run_batch_rollback_accounting) {
  ImportFixture fixture("run_rollback");
  std::vector<std::string> files;
  for (int i = 0; i < 50; ++i) {
    char name[32];
    std::snprintf(name, sizeof(name), "bulk%02d.wav", i);
    files.push_back(fixture.writeSource(name, wavFile(8000, 1, 16, 400)));
  }
  // The 51st row lands in the second batch and is made to fail through a SQLite
  // trigger, so the batch rolls back while the first batch stays committed.
  const std::string failing =
      fixture.writeSource("ROLLBACK-ME.wav", wavFile(8000, 1, 16, 400));
  files.push_back(failing);
  execSql(fixture.library.tracksPath(),
          "CREATE TRIGGER fp_test_rollback BEFORE INSERT ON tracks"
          " WHEN NEW.title = 'ROLLBACK-ME'"
          " BEGIN SELECT RAISE(ABORT, 'blocked by test trigger'); END;");

  const fp::Json result = fixture.run(files);
  // Only the NEW rows of the failed batch are un-counted as imported ...
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(50));
  FP_CHECK_EQ(result.getInt64("skipped"), static_cast<int64_t>(0));
  // ... and every row of that batch is reported (ImportPipeline.swift:242-250).
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(1));
  const std::string failingTarget =
      fixture.libraryPath("Unknown Artist/Unknown Album/ROLLBACK-ME.wav");
  FP_CHECK(hasError(result, failingTarget, "database insert failed"));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(50));
  FP_CHECK_EQ(fixture.library.trackIdByPath(failingTarget), static_cast<int64_t>(0));
  // The copied file stays on disk so a later re-import reuses it.
  FP_CHECK(fs::exists(failingTarget));
}

// ── lyrics baseline ────────────────────────────────────────────────────────

FP_TEST(import_run_lyrics_sidecar_wins_over_embedded) {
  ImportFixture fixture("run_sidecar");
  FlacTags tags;
  tags.title = "Sidecar";
  tags.artist = "Artist";
  tags.album = "Album";
  tags.lyrics = "embedded lyrics";
  const std::string sourcePath = fixture.writeSource("Song.flac", flacFile(tags));
  // The sidecar sits next to the LIBRARY target (the copy lands in that dir);
  // a .lrc beside the audio is a file-provided baseline of its own.
  const std::string sidecar = fixture.libraryPath("Artist/Album/Song.lrc");
  writeFile(sidecar, "sidecar lyrics");

  const fp::Json result = fixture.run({sourcePath});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  const std::string target = fixture.libraryPath("Artist/Album/Song.flac");
  const fp::Json row = fixture.trackRow(target);
  FP_CHECK_EQ(jsonString(row["lrc_path"]), sidecar);
  FP_CHECK_EQ(jsonString(row["lyrics_source"]), std::string("sidecar"));
  const int64_t id = fixture.library.trackIdByPath(target);
  FP_CHECK(!fs::exists(fixture.policy().autoLrcPath(target, id)));
}

FP_TEST(import_run_cover_write_failure_records_no_source) {
  ImportFixture fixture("run_cover_fail");
  FlacTags tags;
  tags.title = "Blocked";
  tags.artist = "Artist";
  tags.album = "Album";
  tags.artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + rep('\x55', 8);
  const std::string sourcePath = fixture.writeSource("Song.flac", flacFile(tags));
  // A non-empty directory where cover.jpg must go makes the atomic write fail
  // (rename cannot replace it), like Data.write(.atomic) in the Swift shell.
  const std::string coverPath = fixture.libraryPath("Artist/Album/.covers/cover.jpg");
  writeFile(coverPath + "/blocker", "x");

  const fp::Json result = fixture.run({sourcePath});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(1));
  const fp::Json row = fixture.trackRow(fixture.libraryPath("Artist/Album/Song.flac"));
  // Only a cover that actually landed on disk is "from file".
  FP_CHECK(row["cover_path"].isNull());
  FP_CHECK(row["cover_source"].isNull());
  FP_CHECK(fs::is_directory(coverPath));
}

FP_TEST(import_run_empty_input_is_empty_result) {
  ImportFixture fixture("run_empty");
  const fp::Json result = fixture.run({});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result.getInt64("skipped"), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));
  FP_CHECK_EQ(countTracks(fixture), static_cast<int64_t>(0));
}

FP_TEST(import_run_album_shares_one_cover) {
  ImportFixture fixture("run_shared_cover");
  const Bytes artwork = Bytes("\xFF\xD8\xFF\xE0", 4) + rep('\x77', 12);
  FlacTags first;
  first.title = "One";
  first.artist = "Artist";
  first.album = "Album";
  first.artwork = artwork;
  FlacTags second = first;
  second.title = "Two";
  const std::string firstSource =
      fixture.writeSource("One.flac", flacFile(first));
  const std::string secondSource =
      fixture.writeSource("Two.flac", flacFile(second));

  const fp::Json result = fixture.run({firstSource, secondSource});
  FP_CHECK_EQ(result.getInt64("imported"), static_cast<int64_t>(2));
  FP_CHECK_EQ(result["errors"].size(), static_cast<size_t>(0));

  // Every track of an album points at the same <albumDir>/.covers/cover.jpg,
  // and the byte-identical second artwork reuses that file instead of churning
  // a second one.
  const std::string coverPath = fixture.libraryPath("Artist/Album/.covers/cover.jpg");
  const std::string firstTarget = fixture.libraryPath("Artist/Album/One.flac");
  const std::string secondTarget = fixture.libraryPath("Artist/Album/Two.flac");
  FP_CHECK_EQ(jsonString(fixture.trackRow(firstTarget)["cover_path"]), coverPath);
  FP_CHECK_EQ(jsonString(fixture.trackRow(secondTarget)["cover_path"]), coverPath);
  std::error_code ec;
  size_t coverEntries = 0;
  for (const auto& entry : fs::directory_iterator(fixture.libraryPath("Artist/Album/.covers"), ec)) {
    (void)entry;
    ++coverEntries;
  }
  FP_CHECK_EQ(coverEntries, static_cast<size_t>(1));
  FP_CHECK_EQ(readFile(coverPath), artwork);
}
