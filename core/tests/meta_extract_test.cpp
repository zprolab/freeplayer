// FreePlayer core — metadata end-to-end tests.
//
// Synthetic files written to a temp directory are run through fp::meta::extract
// exactly as the import pipeline will call it, plus the filename/sidecar rules
// ported from MetadataTests.swift:8-113. The ffmpeg case is opportunistic: it
// skips silently when no ffmpeg binary is available (CI images may lack one).
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <system_error>
#include <vector>

#if defined(__unix__) || defined(__APPLE__)
#include <unistd.h>
#endif

#include "fp/meta.hpp"
#include "test_util.hpp"

namespace meta = fp::meta;
namespace fs = std::filesystem;

namespace {

using Bytes = std::string;

Bytes rep(uint8_t value, size_t count) { return Bytes(count, static_cast<char>(value)); }
Bytes be16(uint32_t v) {
  Bytes out(2, '\0');
  out[0] = static_cast<char>((v >> 8) & 0xff);
  out[1] = static_cast<char>(v & 0xff);
  return out;
}
Bytes le16(uint32_t v) {
  Bytes out(2, '\0');
  out[0] = static_cast<char>(v & 0xff);
  out[1] = static_cast<char>((v >> 8) & 0xff);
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
Bytes le32(uint32_t v) {
  Bytes out(4, '\0');
  out[0] = static_cast<char>(v & 0xff);
  out[1] = static_cast<char>((v >> 8) & 0xff);
  out[2] = static_cast<char>((v >> 16) & 0xff);
  out[3] = static_cast<char>((v >> 24) & 0xff);
  return out;
}
Bytes be64(uint64_t v) {
  return be32(static_cast<uint32_t>(v >> 32)) +
         be32(static_cast<uint32_t>(v & 0xFFFFFFFFu));
}
Bytes synchsafe(uint32_t v) {
  Bytes out(4, '\0');
  out[0] = static_cast<char>((v >> 21) & 0x7f);
  out[1] = static_cast<char>((v >> 14) & 0x7f);
  out[2] = static_cast<char>((v >> 7) & 0x7f);
  out[3] = static_cast<char>(v & 0x7f);
  return out;
}

std::string writeBytes(const std::string& dir, const std::string& name, const Bytes& bytes) {
  const std::string path = (fs::path(dir) / name).string();
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  out.close();
  return path;
}

void writeText(const std::string& path, const std::string& text) {
  std::ofstream out(path, std::ios::binary | std::ios::trunc);
  out << text;
}

bool near(double actual, double expected, double epsilon = 1e-6) {
  return std::fabs(actual - expected) <= epsilon;
}

// ── fixture builders ──────────────────────────────────────────────────────
Bytes id3Frame(const std::string& id, const Bytes& payload, int version) {
  Bytes out = id;
  out += version == 4 ? synchsafe(static_cast<uint32_t>(payload.size()))
                      : be32(static_cast<uint32_t>(payload.size()));
  out += Bytes(2, '\0');
  out += payload;
  return out;
}
Bytes id3Tag(int version, const Bytes& frames, uint8_t flags = 0) {
  Bytes out = "ID3";
  out.push_back(static_cast<char>(version));
  out.push_back(0);
  out.push_back(static_cast<char>(flags));
  out += synchsafe(static_cast<uint32_t>(frames.size()));
  out += frames;
  return out;
}
Bytes id3Text(uint8_t enc, const std::string& text) {
  return Bytes(1, static_cast<char>(enc)) + text;
}
Bytes id3Txxx(const std::string& desc, const std::string& value) {
  Bytes out(1, '\x03');
  out += desc;
  out.push_back('\0');
  out += value;
  return out;
}
Bytes id3Apic(int type, const std::string& mime, const Bytes& image) {
  Bytes out(1, '\0');
  out += mime;
  out.push_back('\0');
  out.push_back(static_cast<char>(type));
  out.push_back('\0');
  out += image;
  return out;
}

// A complete MPEG1 Layer III frame: 128 kbps, 44.1 kHz, stereo (417 bytes).
Bytes mpegFrame() {
  Bytes frame("\xFF\xFB\x90\x00", 4);  // explicit length: the literal ends in NUL
  frame.resize(417, '\0');
  return frame;
}
Bytes mpegXingFrame(uint32_t frameCount) {
  Bytes frame("\xFF\xFB\x90\x00", 4);  // explicit length: the literal ends in NUL
  frame += rep(0, 32);  // side info
  frame += "Xing";
  frame += be32(0x1);  // frame count present
  frame += be32(frameCount);
  frame.resize(417, '\0');
  return frame;
}

Bytes vorbisBody(const std::vector<std::string>& comments) {
  const std::string vendor = "fp-test";
  Bytes out = le32(static_cast<uint32_t>(vendor.size())) + vendor;
  out += le32(static_cast<uint32_t>(comments.size()));
  for (const auto& comment : comments) {
    out += le32(static_cast<uint32_t>(comment.size()));
    out += comment;
  }
  return out;
}
Bytes flacBlocks(const std::vector<std::pair<int, Bytes>>& blocks) {
  Bytes out = "fLaC";
  for (size_t i = 0; i < blocks.size(); ++i) {
    const bool last = i + 1 == blocks.size();
    const size_t len = blocks[i].second.size();
    out.push_back(static_cast<char>(blocks[i].first | (last ? 0x80 : 0x00)));
    out.push_back(static_cast<char>((len >> 16) & 0xff));
    out.push_back(static_cast<char>((len >> 8) & 0xff));
    out.push_back(static_cast<char>(len & 0xff));
    out += blocks[i].second;
  }
  return out;
}
Bytes flacStreamInfoBody(uint32_t sampleRate, int channels, int bits, uint64_t totalSamples) {
  Bytes out = be16(4096) + be16(4096) + Bytes(6, '\0');
  const uint64_t packed = (static_cast<uint64_t>(sampleRate) << 44) |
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

Bytes atom(const std::string& type, const Bytes& body) {
  return be32(static_cast<uint32_t>(8 + body.size())) + type + body;
}
Bytes mp4DataText(const std::string& text) { return atom("data", be32(1) + be32(0) + text); }

Bytes wavFile(uint16_t channels, uint32_t rate, uint16_t bits, uint32_t dataBytes) {
  const uint32_t blockAlign = channels * (bits / 8);
  const uint32_t byteRate = rate * blockAlign;
  Bytes fmt = "fmt ";
  fmt += le32(16);
  fmt += le16(1) + le16(channels) + le32(rate) + le32(byteRate) + le16(blockAlign) +
         le16(bits);
  Bytes data = "data";
  data += le32(dataBytes);
  data += rep(0, dataBytes);
  Bytes out = "RIFF";
  out += le32(static_cast<uint32_t>(4 + fmt.size() + data.size()));
  out += "WAVE";
  out += fmt;
  out += data;
  return out;
}

Bytes aiffFile(uint16_t channels, uint32_t frames, uint16_t bits, double rate) {
  int exponent = 0;
  double mantissa = rate;
  while (mantissa >= 1.0) {
    mantissa /= 2.0;
    ++exponent;
  }
  const uint64_t mant = static_cast<uint64_t>(mantissa * std::ldexp(1.0, 63));
  Bytes comm = "COMM";
  comm += be32(18);
  comm += be16(channels) + be32(frames) + be16(bits);
  comm += be16(static_cast<uint16_t>(16383 + exponent)) + be64(mant);
  Bytes ssnd = "SSND";
  const Bytes audio = rep(0, 64);
  ssnd += be32(static_cast<uint32_t>(8 + audio.size()));
  ssnd += be32(0) + be32(0);
  ssnd += audio;
  Bytes out = "FORM";
  out += be32(static_cast<uint32_t>(4 + comm.size() + ssnd.size()));
  out += "AIFF";
  out += comm + ssnd;
  return out;
}

const char* findFfmpeg() {
  static const char* const kCandidates[] = {
      "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg",
  };
#if defined(__unix__) || defined(__APPLE__)
  for (const char* candidate : kCandidates) {
    if (::access(candidate, X_OK) == 0) return candidate;
  }
  const char* path = std::getenv("PATH");
  if (!path) return nullptr;
  std::string remaining(path);
  size_t start = 0;
  while (start <= remaining.size()) {
    const size_t colon = remaining.find(':', start);
    const std::string dir =
        remaining.substr(start, colon == std::string::npos ? std::string::npos : colon - start);
    if (!dir.empty()) {
      const std::string candidate = dir + "/ffmpeg";
      if (::access(candidate.c_str(), X_OK) == 0) {
        static std::string found;
        found = candidate;
        return found.c_str();
      }
    }
    if (colon == std::string::npos) break;
    start = colon + 1;
  }
#else
  (void)kCandidates;
#endif
  return nullptr;
}

}  // namespace

// ── Failure signalling ────────────────────────────────────────────────────
FP_TEST(meta_extract_missing_file_fails) {
  meta::TrackMeta track;
  std::string error;
  FP_CHECK(!meta::extract("/nonexistent/dir/song.mp3", &track, &error));
  FP_CHECK(!error.empty());
  FP_CHECK(track.duration == 0.0);  // output was reset before the I/O attempt
  FP_CHECK(track.title.empty());

  // A directory is not a regular file.
  const std::string dir = fptest::tempDir("meta_dir");
  std::string dirError;
  FP_CHECK(!meta::extract(dir, &track, &dirError));
  FP_CHECK(!dirError.empty());
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_unsupported_extension_fails) {
  const std::string dir = fptest::tempDir("meta_ext");
  const std::string path = writeBytes(dir, "song.txt", "not audio");
  meta::TrackMeta track;
  std::string error;
  FP_CHECK(!meta::extract(path, &track, &error));
  FP_CHECK(error.find("unsupported") != std::string::npos);
  fptest::removeDir(dir);
}

FP_TEST(meta_is_audio_extension_matches_paths_swift) {
  // Paths.swift:15-18, kept here as the module's private copy.
  static const char* const kAudio[] = {"mp3", "flac", "m4a", "mp4", "aac", "wav", "aif",
                                       "aiff", "m4b", "ogg", "oga", "opus"};
  for (const char* ext : kAudio) {
    FP_CHECK(meta::isAudioExtension(ext));
    FP_CHECK(meta::isAudioExtension(std::string(".") + ext));
    FP_CHECK(meta::isAudioFile(std::string("song.") + ext));
  }
  FP_CHECK(meta::isAudioExtension("FLAC"));
  FP_CHECK(meta::isAudioFile("/a/b/Track.MP3"));
  FP_CHECK(!meta::isAudioExtension("wma"));
  FP_CHECK(!meta::isAudioExtension("ape"));
  FP_CHECK(!meta::isAudioExtension(""));
  FP_CHECK(!meta::isAudioExtension("txt"));
  FP_CHECK(!meta::isAudioFile("no-extension"));
}

// ── Synthetic end-to-end ──────────────────────────────────────────────────
FP_TEST(meta_extract_synthetic_wav) {
  const std::string dir = fptest::tempDir("meta_wav_e2e");
  // One second of 44.1 kHz stereo 16-bit PCM, no tags at all.
  const Bytes bytes = wavFile(2, 44100, 16, 176400);
  const std::string path = writeBytes(dir, "Synthetic Song.wav", bytes);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK(error.empty());
  FP_CHECK_EQ(track.fileName, "Synthetic Song.wav");
  FP_CHECK_EQ(track.fileFormat, "wav");
  // No tags -> filename-derived fallback, exactly like Metadata.swift:633-636.
  FP_CHECK_EQ(track.metaSource, "filename");
  FP_CHECK_EQ(track.title, "Synthetic Song");
  FP_CHECK(track.artist.empty());
  FP_CHECK(track.album.empty());
  FP_CHECK_EQ(track.year, -1);
  FP_CHECK_EQ(track.trackNumber, -1);
  FP_CHECK_EQ(track.discNumber, -1);
  FP_CHECK_EQ(track.sampleRate, 44100);
  FP_CHECK_EQ(track.channels, 2);
  FP_CHECK(near(track.duration, 1.0, 1e-9));
  FP_CHECK_EQ(track.bitrate, 1411200);
  FP_CHECK_EQ(track.fileSize, static_cast<int64_t>(bytes.size()));
  FP_CHECK(track.lyrics.empty());
  FP_CHECK(track.lyricsSource.empty());
  FP_CHECK(track.artwork.bytes.empty());
  FP_CHECK(track.coverSource.empty());
  FP_CHECK(!track.hasReplayGain);
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_wav_list_tags_are_file_source) {
  const std::string dir = fptest::tempDir("meta_wav_tags");
  Bytes list = "INFO";
  auto item = [](const std::string& id, const std::string& text) {
    Bytes out = id;
    out += le32(static_cast<uint32_t>(text.size() + 1));
    out += text;
    out.push_back('\0');
    if ((text.size() + 1) % 2 != 0) out.push_back('\0');
    return out;
  };
  list += item("INAM", "Tagged Title");
  list += item("IART", "Tagged Artist");
  Bytes fmt = "fmt ";
  fmt += le32(16);
  fmt += le16(1) + le16(2) + le32(44100) + le32(176400) + le16(4) + le16(16);
  Bytes chunks = fmt + "LIST" + le32(static_cast<uint32_t>(list.size())) + list;
  Bytes file = "RIFF";
  file += le32(static_cast<uint32_t>(4 + chunks.size()));
  file += "WAVE" + chunks;
  const std::string path = writeBytes(dir, "Tagged.wav", file);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "file");
  FP_CHECK_EQ(track.title, "Tagged Title");
  FP_CHECK_EQ(track.artist, "Tagged Artist");
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_mp3_filename_fallback) {
  const std::string dir = fptest::tempDir("meta_mp3_bare");
  // No ID3 tag, a handful of valid MPEG frames: still a usable audio file.
  Bytes file;
  for (int i = 0; i < 16; ++i) file += mpegFrame();
  const std::string path = writeBytes(dir, "Bare Track_EM.mp3", file);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "filename");
  // cleanAudioStem strips the downloader suffix (Metadata.swift:34-44).
  FP_CHECK_EQ(track.title, "Bare Track");
  FP_CHECK_EQ(track.fileFormat, "mp3");
  FP_CHECK_EQ(track.sampleRate, 44100);
  FP_CHECK_EQ(track.channels, 2);
  FP_CHECK(near(track.duration, 16.0 * 417.0 * 8.0 / 128000.0, 1e-6));
  FP_CHECK_EQ(track.bitrate, 128000);
  FP_CHECK(track.lyrics.empty());
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_mp3_id3_tags_replaygain_lyrics_cover) {
  const std::string dir = fptest::tempDir("meta_mp3_tagged");
  Bytes frames;
  frames += id3Frame("TIT2", id3Text(0, "Tagged Title"), 3);
  frames += id3Frame("TPE1", id3Text(0, "Tagged Artist"), 3);
  frames += id3Frame("TALB", id3Text(0, "Tagged Album"), 3);
  frames += id3Frame("TYER", id3Text(0, "2003"), 3);
  frames += id3Frame("TCON", id3Text(0, "Rock"), 3);
  frames += id3Frame("TRCK", id3Text(0, "7/12"), 3);
  frames += id3Frame("TPOS", id3Text(0, "1/2"), 3);
  frames += id3Frame("TXXX", id3Txxx("REPLAYGAIN_TRACK_GAIN", "-6.50 dB"), 3);
  frames += id3Frame("TXXX", id3Txxx("REPLAYGAIN_TRACK_PEAK", "0.987654"), 3);
  Bytes uslt(1, '\x03');
  uslt += "eng";
  uslt.push_back('\0');
  uslt += "embedded lyrics";
  frames += id3Frame("USLT", uslt, 3);
  const Bytes jpeg = Bytes{'\xFF', '\xD8', '\xFF', '\xE0'} + rep(0x33, 12);
  frames += id3Frame("APIC", id3Apic(3, "image/jpeg", jpeg), 3);

  Bytes file = id3Tag(3, frames);
  file += mpegXingFrame(200);  // 200 frames * 1152 / 44100 = 5.224489 s
  for (int i = 0; i < 4; ++i) file += mpegFrame();
  const std::string path = writeBytes(dir, "Tagged.mp3", file);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "file");
  FP_CHECK_EQ(track.title, "Tagged Title");
  FP_CHECK_EQ(track.artist, "Tagged Artist");
  FP_CHECK_EQ(track.album, "Tagged Album");
  FP_CHECK_EQ(track.genre, "Rock");
  FP_CHECK_EQ(track.year, 2003);
  FP_CHECK_EQ(track.trackNumber, 7);
  FP_CHECK_EQ(track.discNumber, 1);
  FP_CHECK(near(track.duration, 200.0 * 1152.0 / 44100.0, 1e-6));
  FP_CHECK(track.hasReplayGain);
  FP_CHECK(near(track.replayGainGain, -6.50, 1e-6));
  FP_CHECK(near(track.replayGainPeak, 0.987654, 1e-9));
  FP_CHECK_EQ(track.lyrics, "embedded lyrics");
  FP_CHECK_EQ(track.lyricsSource, "file");
  FP_CHECK_EQ(track.coverSource, "file");
  FP_CHECK_EQ(track.artwork.mime, "image/jpeg");
  FP_CHECK_EQ(track.artwork.bytes, jpeg);
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_flac_end_to_end) {
  const std::string dir = fptest::tempDir("meta_flac_e2e");
  const Bytes picture = rep(0xAB, 32);
  const Bytes file = flacBlocks({
      {0, flacStreamInfoBody(48000, 2, 24, 96000)},  // 2 s
      {4, vorbisBody({"TITLE=Flac Title", "ARTIST=Flac Artist", "ALBUM=Flac Album",
                      "GENRE=Ambient", "DATE=2011-09-01", "TRACKNUMBER=4",
                      "DISCNUMBER=2", "REPLAYGAIN_TRACK_GAIN=-7.23 dB",
                      "LYRICS=flac lyrics"})},
      {6, flacPictureBody(3, "image/jpeg", picture)},
  });
  const std::string path = writeBytes(dir, "Flac Song.flac", file);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "file");
  FP_CHECK_EQ(track.fileFormat, "flac");
  FP_CHECK_EQ(track.title, "Flac Title");
  FP_CHECK_EQ(track.artist, "Flac Artist");
  FP_CHECK_EQ(track.album, "Flac Album");
  FP_CHECK_EQ(track.genre, "Ambient");
  FP_CHECK_EQ(track.year, 2011);
  FP_CHECK_EQ(track.trackNumber, 4);
  FP_CHECK_EQ(track.discNumber, 2);
  FP_CHECK_EQ(track.sampleRate, 48000);
  FP_CHECK_EQ(track.channels, 2);
  FP_CHECK(near(track.duration, 2.0, 1e-9));
  FP_CHECK(track.bitrate > 0);
  FP_CHECK(track.hasReplayGain);
  FP_CHECK(near(track.replayGainGain, -7.23, 1e-6));
  FP_CHECK(near(track.replayGainPeak, 0.0, 1e-12));
  FP_CHECK_EQ(track.lyrics, "flac lyrics");
  FP_CHECK_EQ(track.coverSource, "file");
  FP_CHECK_EQ(track.artwork.bytes, picture);
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_m4a_end_to_end) {
  const std::string dir = fptest::tempDir("meta_m4a_e2e");
  Bytes entry(6, '\0');
  entry += be16(1) + be16(0) + be16(0) + be32(0);
  entry += be16(2) + be16(16) + be16(0) + be16(0) + be32(44100u << 16);
  Bytes stsdBody(4, '\0');
  stsdBody += be32(1) + atom("mp4a", entry);
  const Bytes trak =
      atom("trak", atom("mdia", atom("minf", atom("stbl", atom("stsd", stsdBody)))));
  Bytes mvhdBody(4, '\0');
  mvhdBody += be32(0) + be32(0) + be32(1000) + be32(2500);  // 2.5 s
  Bytes items;
  items += atom("\xA9nam", mp4DataText("M4A Title"));
  items += atom("\xA9" "ART", mp4DataText("M4A Artist"));
  items += atom("\xA9" "alb", mp4DataText("M4A Album"));
  items += atom("\xA9" "gen", mp4DataText("Pop"));
  items += atom("\xA9" "day", mp4DataText("2019"));
  items += atom("\xA9" "lyr", mp4DataText("m4a lyrics"));
  items += atom("trkn", atom("data", be32(0) + be32(0) + be16(0) + be16(5) + be16(10) +
                                  be16(0)));
  const Bytes udta = atom("udta", atom("meta", Bytes(4, '\0') + atom("ilst", items)));
  const Bytes moov = atom("moov", atom("mvhd", mvhdBody) + trak + udta);
  Bytes file = atom("ftyp", Bytes("M4A \0\0\0\0", 8));
  file += atom("mdat", rep(0x11, 64));
  file += moov;  // moov after mdat, like iTunes/ffmpeg write it
  const std::string path = writeBytes(dir, "M4A Song.m4a", file);

  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "file");
  FP_CHECK_EQ(track.fileFormat, "m4a");
  FP_CHECK_EQ(track.title, "M4A Title");
  FP_CHECK_EQ(track.artist, "M4A Artist");
  FP_CHECK_EQ(track.album, "M4A Album");
  FP_CHECK_EQ(track.genre, "Pop");
  FP_CHECK_EQ(track.year, 2019);
  FP_CHECK_EQ(track.trackNumber, 5);
  FP_CHECK_EQ(track.sampleRate, 44100);
  FP_CHECK_EQ(track.channels, 2);
  FP_CHECK(near(track.duration, 2.5, 1e-9));
  FP_CHECK_EQ(track.lyrics, "m4a lyrics");
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_m4a_without_tags_uses_filename) {
  const std::string dir = fptest::tempDir("meta_m4a_bare");
  Bytes mvhdBody(4, '\0');
  mvhdBody += be32(0) + be32(0) + be32(600) + be32(600);
  const Bytes moov = atom("moov", atom("mvhd", mvhdBody));
  Bytes file = atom("ftyp", Bytes("M4A \0\0\0\0", 8));
  file += moov;
  const std::string path = writeBytes(dir, "Untagged.m4a", file);
  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "filename");
  FP_CHECK_EQ(track.title, "Untagged");
  FP_CHECK(near(track.duration, 1.0, 1e-9));
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_aiff_end_to_end) {
  const std::string dir = fptest::tempDir("meta_aiff_e2e");
  const std::string path = writeBytes(dir, "Aiff Song.aiff", aiffFile(2, 88200, 16, 44100.0));
  meta::TrackMeta track;
  std::string error;
  FP_CHECK(meta::extract(path, &track, &error));
  FP_CHECK_EQ(track.metaSource, "filename");
  FP_CHECK_EQ(track.fileFormat, "aiff");
  FP_CHECK_EQ(track.sampleRate, 44100);
  FP_CHECK_EQ(track.channels, 2);
  FP_CHECK(near(track.duration, 2.0, 1e-5));
  FP_CHECK_EQ(track.bitrate, 44100LL * 2 * 16);
  fptest::removeDir(dir);
}

// ── Filename stem cleanup (MetadataTests.swift:8-48) ──────────────────────
FP_TEST(meta_clean_audio_stem_rules) {
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_EM"), "Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_L"), "Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("Track_ABC"), "Track");
  FP_CHECK_EQ(meta::cleanAudioStem("Normal Song Title"), "Normal Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("Short"), "Short");
  FP_CHECK_EQ(meta::cleanAudioStem("Song ABCDE"), "Song ABCDE");
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_A"), "Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("NoSuffixHere"), "NoSuffixHere");
  // Only strips at END of string.
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_EM.flac"), "Song Title_EM.flac");
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_CD"), "Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_ABCD"), "Song Title");
  FP_CHECK_EQ(meta::cleanAudioStem("Song Title_ABCDE"), "Song Title_ABCDE");
  FP_CHECK_EQ(meta::cleanAudioStem(""), "");
  FP_CHECK_EQ(meta::cleanAudioStem("_AB"), "");
  FP_CHECK_EQ(meta::cleanAudioStem("Caf\xC3\xA9_EM"), "Caf\xC3\xA9");
}

// ── Sidecar .lrc lookup (Metadata.swift:46-73) ────────────────────────────
FP_TEST(meta_sidecar_lrc_exact_match) {
  const std::string dir = fptest::tempDir("meta_lrc_exact");
  const std::string audioPath = writeBytes(dir, "My Song.mp3", "dummy");
  const std::string lrcPath = (fs::path(dir) / "My Song.lrc").string();
  writeText(lrcPath, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), lrcPath);
  fptest::removeDir(dir);
}

FP_TEST(meta_sidecar_lrc_numeric_suffix_ignored) {
  const std::string dir = fptest::tempDir("meta_lrc_numeric");
  const std::string audioPath = writeBytes(dir, "Song.mp3", "dummy");
  // The host's own auto-fetched "<stem>.<trackId>.lrc" must never match.
  writeText((fs::path(dir) / "Song.12345.lrc").string(), "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), "");
  // An exact sidecar still wins when both exist.
  const std::string exact = (fs::path(dir) / "Song.lrc").string();
  writeText(exact, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), exact);
  fptest::removeDir(dir);
}

FP_TEST(meta_sidecar_lrc_downloader_suffix_and_prefix) {
  const std::string dir = fptest::tempDir("meta_lrc_prefix");
  // Audio "Track Name_AB" cleans to "Track Name": exact stem match.
  const std::string audioPath = writeBytes(dir, "Track Name_AB.mp3", "dummy");
  const std::string lrcPath = (fs::path(dir) / "Track Name.lrc").string();
  writeText(lrcPath, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), lrcPath);
  fptest::removeDir(dir);

  // Prefix rule: the candidate stem must START WITH the audio stem ("Welcome
  // Home" is a prefix of "Welcome Home, Son (Remaster)"), both >= 8 Characters
  // (Metadata.swift:60-71).
  const std::string dir2 = fptest::tempDir("meta_lrc_prefix2");
  const std::string audioPath2 = writeBytes(dir2, "Welcome Home.mp3", "dummy");
  const std::string lrcPath2 =
      (fs::path(dir2) / "Welcome Home, Son (Remaster).lrc").string();
  writeText(lrcPath2, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath2), lrcPath2);
  fptest::removeDir(dir2);
}

FP_TEST(meta_sidecar_lrc_short_stems_and_misses) {
  const std::string dir = fptest::tempDir("meta_lrc_miss");
  // Prefix matching requires at least 8 characters (Metadata.swift:68).
  const std::string audioPath = writeBytes(dir, "Hi.mp3", "dummy");
  writeText((fs::path(dir) / "Hi There.lrc").string(), "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), "");
  // An unrelated, long-enough name is not a prefix either.
  const std::string audioPath2 = writeBytes(dir, "Unmatched.mp3", "dummy");
  writeText((fs::path(dir) / "Different Song.lrc").string(), "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath2), "");
  // Non-.lrc files are ignored.
  const std::string audioPath3 = writeBytes(dir, "Aaaa.mp3", "dummy");
  writeText((fs::path(dir) / "Aaaa.aaa").string(), "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath3), "");
  // Nonexistent directory.
  FP_CHECK_EQ(meta::findSidecarLrc("/nonexistent/dir/song.mp3"), "");
  fptest::removeDir(dir);
}

FP_TEST(meta_sidecar_lrc_case_insensitive_prefix) {
  const std::string dir = fptest::tempDir("meta_lrc_case");
  const std::string audioPath = writeBytes(dir, "Welcome Home.mp3", "dummy");
  const std::string lrcPath = (fs::path(dir) / "welcome home, extended mix.lrc").string();
  writeText(lrcPath, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath), lrcPath);
  // Uppercase extension is still an .lrc sidecar.
  const std::string dir2 = fptest::tempDir("meta_lrc_ext");
  const std::string audioPath2 = writeBytes(dir2, "Another Track.mp3", "dummy");
  const std::string lrcPath2 = (fs::path(dir2) / "Another Track.LRC").string();
  writeText(lrcPath2, "test");
  FP_CHECK_EQ(meta::findSidecarLrc(audioPath2), lrcPath2);
  fptest::removeDir(dir);
  fptest::removeDir(dir2);
}

// ── ffmpeg integration (skipped when the tool is unavailable) ─────────────
FP_TEST(meta_extract_real_files_from_ffmpeg) {
  const char* ffmpeg = findFfmpeg();
  if (!ffmpeg) return;  // no ffmpeg on this machine: nothing to check
  const std::string dir = fptest::tempDir("meta_ffmpeg");
  auto run = [&](const std::string& output, const std::string& codecArgs) {
    const std::string command = std::string("\"") + ffmpeg +
                                "\" -hide_banner -loglevel error -y -nostdin"
                                " -f lavfi -i \"sine=frequency=440:duration=1.5\" " +
                                codecArgs + " -metadata title=\"FF Title\"" +
                                " -metadata artist=\"FF Artist\" -metadata album=\"FF Album\"" +
                                " -metadata date=\"2021\" -metadata track=\"3/9\"" +
                                " -metadata genre=\"Jazz\" \"" +
                                output + "\" > /dev/null 2>&1";
    return std::system(command.c_str()) == 0;
  };

  // FLAC (Vorbis comments, STREAMINFO).
  const std::string flacPath = (fs::path(dir) / "ff.flac").string();
  if (run(flacPath, "-c:a flac")) {
    meta::TrackMeta track;
    std::string error;
    FP_CHECK(meta::extract(flacPath, &track, &error));
    FP_CHECK_EQ(track.fileFormat, "flac");
    FP_CHECK_EQ(track.metaSource, "file");
    FP_CHECK_EQ(track.title, "FF Title");
    FP_CHECK_EQ(track.artist, "FF Artist");
    FP_CHECK_EQ(track.album, "FF Album");
    FP_CHECK_EQ(track.genre, "Jazz");
    FP_CHECK_EQ(track.year, 2021);
    FP_CHECK_EQ(track.trackNumber, 3);
    FP_CHECK_EQ(track.sampleRate, 44100);
    FP_CHECK_EQ(track.channels, 1);
    FP_CHECK(near(track.duration, 1.5, 0.2));
    FP_CHECK(track.bitrate > 0);
  }

  // MP3 (ID3v2.4 written by ffmpeg, Xing/Info header, an encoder delay).
  const std::string mp3Path = (fs::path(dir) / "ff.mp3").string();
  if (run(mp3Path, "-c:a libmp3lame -q:a 4")) {
    meta::TrackMeta track;
    std::string error;
    FP_CHECK(meta::extract(mp3Path, &track, &error));
    FP_CHECK_EQ(track.fileFormat, "mp3");
    FP_CHECK_EQ(track.title, "FF Title");
    FP_CHECK_EQ(track.artist, "FF Artist");
    FP_CHECK_EQ(track.sampleRate, 44100);
    FP_CHECK_EQ(track.channels, 1);
    FP_CHECK(near(track.duration, 1.5, 0.3));
    FP_CHECK_EQ(track.metaSource, "file");
  }

  // M4A (moov at the end, ilst tags, stsd sample rate/channels).
  const std::string m4aPath = (fs::path(dir) / "ff.m4a").string();
  if (run(m4aPath, "-c:a aac -b:a 128k")) {
    meta::TrackMeta track;
    std::string error;
    FP_CHECK(meta::extract(m4aPath, &track, &error));
    FP_CHECK_EQ(track.fileFormat, "m4a");
    FP_CHECK_EQ(track.title, "FF Title");
    FP_CHECK_EQ(track.artist, "FF Artist");
    FP_CHECK_EQ(track.album, "FF Album");
    FP_CHECK_EQ(track.sampleRate, 44100);
    FP_CHECK_EQ(track.channels, 1);
    FP_CHECK(near(track.duration, 1.5, 0.3));
  }

  // WAV (fmt/data, no tags -> filename fallback).
  const std::string wavPath = (fs::path(dir) / "ff.wav").string();
  if (run(wavPath, "-c:a pcm_s16le")) {
    meta::TrackMeta track;
    std::string error;
    FP_CHECK(meta::extract(wavPath, &track, &error));
    FP_CHECK_EQ(track.fileFormat, "wav");
    FP_CHECK_EQ(track.sampleRate, 44100);
    FP_CHECK_EQ(track.channels, 1);
    FP_CHECK(near(track.duration, 1.5, 0.05));
  }
  fptest::removeDir(dir);
}

FP_TEST(meta_extract_garbage_files_fail_cleanly) {
  const std::string dir = fptest::tempDir("meta_garbage");
  // A file with the right extension but no recognisable container must report
  // an error, never a crash (the import pipeline records it as a failed file).
  const Bytes garbage = rep(0x5A, 512);
  const char* const kExtensions[] = {"flac", "wav", "aiff", "m4a", "ogg", "opus", "aac"};
  for (const char* ext : kExtensions) {
    const std::string name = std::string("garbage.") + ext;
    const std::string path = writeBytes(dir, name, garbage);
    meta::TrackMeta track;
    std::string error;
    const bool ok = meta::extract(path, &track, &error);
    FP_CHECK(!ok);
    FP_CHECK(!error.empty());
  }
  // Empty files are not usable audio either.
  const std::string emptyPath = writeBytes(dir, "empty.flac", Bytes());
  meta::TrackMeta emptyTrack;
  std::string emptyError;
  FP_CHECK(!meta::extract(emptyPath, &emptyTrack, &emptyError));
  FP_CHECK(!emptyError.empty());
  fptest::removeDir(dir);
}
