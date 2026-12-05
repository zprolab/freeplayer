// FreePlayer core — metadata parser internals (private to core/src/meta).
//
// Everything here is byte oriented: the syntactic parsers take buffers (or a
// bounds-checked ByteSource) so tests can feed crafted bytes without touching
// the filesystem (core/tests/meta_*_test.cpp include this header with
// `#include "../src/meta/meta_internal.hpp"`; it is deliberately NOT in the
// public include dir).
//
// Ported from shell/Sources/Core/Metadata.swift. Comments cite the Swift lines
// the behaviour comes from. Threat model: every byte here is untrusted (the
// import pipeline parses arbitrary downloaded files), so:
//   * all reads go through Reader or a size-checked ByteSource;
//   * every declared length is validated against the bytes actually present;
//   * allocations are capped (artwork, tag strings, comment counts).
#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <map>
#include <string>
#include <vector>

#include "fp/meta.hpp"

namespace fp {
namespace meta {
namespace detail {

using TagMap = std::map<std::string, std::string>;

// ── Resource caps ───────────────────────────────────────────────────────────
// Bounds on everything an untrusted file may make us allocate. Values are far
// above anything real taggers produce (largest embedded covers are a few MiB).
constexpr size_t kMaxArtworkBytes = 32u * 1024u * 1024u;   // 32 MiB
constexpr size_t kMaxTagStringBytes = 4u * 1024u * 1024u;  // one tag value
constexpr size_t kMaxLyricsBytes = 4u * 1024u * 1024u;
constexpr size_t kMaxCommentEntries = 65536;               // entries per comment block
constexpr size_t kMaxId3TagBytes = 64u * 1024u * 1024u;    // whole ID3v2 tag
constexpr size_t kMaxContainerBoxBytes = 64u * 1024u * 1024u;  // MP4 moov / FLAC block
constexpr size_t kMaxWalkSteps = 1u << 20;                 // atom/page/chunk walk cap
constexpr size_t kMaxMp3ProbeBytes = 256u * 1024u;         // first frames probe
constexpr size_t kMaxOggTailBytes = 1u * 1024u * 1024u;    // last-page granule scan
constexpr size_t kMaxTagMapEntries = 1024;

// Technical facts a container can state.
struct AudioInfo {
  double duration = 0.0;
  int sampleRate = 0;
  int channels = 0;
  int bitsPerSample = 0;
  int64_t bitrate = 0;        // bps when the container states one; 0 = unknown
  uint64_t totalSamples = 0;  // exact sample count when the container states it
};

// ── Raw scalar readers (caller must bounds-check) ───────────────────────────
inline uint16_t getBe16(const uint8_t* p) {
  return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8) | p[1]);
}
inline uint16_t getLe16(const uint8_t* p) {
  return static_cast<uint16_t>((static_cast<uint16_t>(p[1]) << 8) | p[0]);
}
inline uint32_t getBe24(const uint8_t* p) {
  return (static_cast<uint32_t>(p[0]) << 16) | (static_cast<uint32_t>(p[1]) << 8) | p[2];
}
inline uint32_t getBe32(const uint8_t* p) {
  return (static_cast<uint32_t>(p[0]) << 24) | (static_cast<uint32_t>(p[1]) << 16) |
         (static_cast<uint32_t>(p[2]) << 8) | p[3];
}
inline uint32_t getLe32(const uint8_t* p) {
  return (static_cast<uint32_t>(p[3]) << 24) | (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[1]) << 8) | p[0];
}
inline uint64_t getBe64(const uint8_t* p) {
  return (static_cast<uint64_t>(getBe32(p)) << 32) | getBe32(p + 4);
}
inline uint64_t getLe64(const uint8_t* p) {
  return (static_cast<uint64_t>(getLe32(p + 4)) << 32) | getLe32(p);
}
/// ID3v2 frame/tag sizes: four 7-bit bytes (Metadata.swift:300-301).
inline uint32_t getSynchsafe32(const uint8_t* p) {
  return (static_cast<uint32_t>(p[0] & 0x7f) << 21) | (static_cast<uint32_t>(p[1] & 0x7f) << 14) |
         (static_cast<uint32_t>(p[2] & 0x7f) << 7) | static_cast<uint32_t>(p[3] & 0x7f);
}
inline uint32_t fourcc(const char* s) {
  return (static_cast<uint32_t>(static_cast<uint8_t>(s[0])) << 24) |
         (static_cast<uint32_t>(static_cast<uint8_t>(s[1])) << 16) |
         (static_cast<uint32_t>(static_cast<uint8_t>(s[2])) << 8) |
         static_cast<uint32_t>(static_cast<uint8_t>(s[3]));
}
inline std::string fourccToString(uint32_t v) {
  std::string s(4, '\0');
  s[0] = static_cast<char>((v >> 24) & 0xff);
  s[1] = static_cast<char>((v >> 16) & 0xff);
  s[2] = static_cast<char>((v >> 8) & 0xff);
  s[3] = static_cast<char>(v & 0xff);
  return s;
}
/// True when all four bytes are printable ASCII (atom/frame IDs we understand).
inline bool isFourccAscii(uint32_t v) {
  for (int i = 0; i < 4; ++i) {
    const uint8_t c = static_cast<uint8_t>((v >> (24 - 8 * i)) & 0xff);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

// ── Bounds-checked cursor ───────────────────────────────────────────────────
// Every primitive returns false on overrun instead of reading. Scalar helpers
// above take raw pointers and are only used after the caller bounds-checked.
class Reader {
 public:
  Reader() = default;
  Reader(const uint8_t* data, size_t size) : data_(data), size_(size) {}

  const uint8_t* data() const { return data_; }
  size_t size() const { return size_; }
  size_t pos() const { return pos_; }
  size_t remaining() const { return size_ - pos_; }
  bool atEnd() const { return pos_ >= size_; }

  bool seek(size_t pos) {
    if (pos > size_) return false;
    pos_ = pos;
    return true;
  }
  bool skip(size_t n) {
    if (n > remaining()) return false;
    pos_ += n;
    return true;
  }

  bool u8(uint8_t* v) {
    if (remaining() < 1) return false;
    *v = data_[pos_++];
    return true;
  }
  bool u16be(uint16_t* v) {
    if (remaining() < 2) return false;
    *v = static_cast<uint16_t>((static_cast<uint16_t>(data_[pos_]) << 8) | data_[pos_ + 1]);
    pos_ += 2;
    return true;
  }
  bool u16le(uint16_t* v) {
    if (remaining() < 2) return false;
    *v = static_cast<uint16_t>((static_cast<uint16_t>(data_[pos_ + 1]) << 8) | data_[pos_]);
    pos_ += 2;
    return true;
  }
  bool u24be(uint32_t* v) {
    if (remaining() < 3) return false;
    *v = (static_cast<uint32_t>(data_[pos_]) << 16) | (static_cast<uint32_t>(data_[pos_ + 1]) << 8) |
         data_[pos_ + 2];
    pos_ += 3;
    return true;
  }
  bool u32be(uint32_t* v) {
    if (remaining() < 4) return false;
    *v = getBe32(data_ + pos_);
    pos_ += 4;
    return true;
  }
  bool u32le(uint32_t* v) {
    if (remaining() < 4) return false;
    *v = getLe32(data_ + pos_);
    pos_ += 4;
    return true;
  }
  bool u64be(uint64_t* v) {
    if (remaining() < 8) return false;
    *v = getBe64(data_ + pos_);
    pos_ += 8;
    return true;
  }
  bool u64le(uint64_t* v) {
    if (remaining() < 8) return false;
    *v = getLe64(data_ + pos_);
    pos_ += 8;
    return true;
  }

  /// Borrows `n` bytes without copying; the pointer stays valid as long as the
  /// underlying buffer does.
  bool bytes(size_t n, const uint8_t** out) {
    if (n > remaining()) return false;
    *out = data_ + pos_;
    pos_ += n;
    return true;
  }
  bool peekBytes(size_t n, const uint8_t** out) const {
    if (n > remaining()) return false;
    *out = data_ + pos_;
    return true;
  }
  /// Copies `n` bytes; refuses lengths above `cap` so a bogus declared string
  /// length cannot allocate arbitrarily.
  bool string(size_t n, std::string* out, size_t cap = kMaxTagStringBytes) {
    if (n > cap || n > remaining()) return false;
    out->assign(reinterpret_cast<const char*>(data_ + pos_), n);
    pos_ += n;
    return true;
  }
  /// Bounds `n` to what is left, then creates a sub-reader over it.
  bool sub(size_t n, Reader* out) {
    if (n > remaining()) return false;
    *out = Reader(data_ + pos_, n);
    pos_ += n;
    return true;
  }

 private:
  const uint8_t* data_ = nullptr;
  size_t size_ = 0;
  size_t pos_ = 0;
};

// ── Random-access byte source ───────────────────────────────────────────────
// Containers with metadata at a bounded location (MP4 moov, FLAC blocks, Ogg
// tail) are walked through this so a multi-GB file is never slurped into RAM.
// Tests use BufferSource over crafted bytes; extract() uses FileSource.
class ByteSource {
 public:
  virtual ~ByteSource() = default;
  virtual int64_t size() const = 0;
  /// Reads exactly `len` bytes at `offset`. False on any shortfall/error.
  virtual bool read(int64_t offset, size_t len, std::string* out) const = 0;
};

class BufferSource : public ByteSource {
 public:
  BufferSource(const uint8_t* data, size_t size) : data_(data), size_(size) {}
  explicit BufferSource(const std::string& bytes)
      : data_(reinterpret_cast<const uint8_t*>(bytes.data())), size_(bytes.size()) {}

  int64_t size() const override { return static_cast<int64_t>(size_); }
  bool read(int64_t offset, size_t len, std::string* out) const override {
    if (offset < 0) return false;
    const uint64_t off = static_cast<uint64_t>(offset);
    if (off > size_ || len > size_ - off) return false;
    out->assign(reinterpret_cast<const char*>(data_ + off), len);
    return true;
  }

 private:
  const uint8_t* data_ = nullptr;
  size_t size_ = 0;
};

class FileSource : public ByteSource {
 public:
  FileSource() = default;
  ~FileSource() override = default;

  bool open(const std::string& path, std::string* error) {
    std::error_code ec;
    const std::filesystem::path p(path);
    const std::filesystem::file_status st = std::filesystem::status(p, ec);
    if (ec) {
      if (error) *error = "cannot stat file: " + ec.message();
      return false;
    }
    if (!std::filesystem::exists(st)) {
      if (error) *error = "file not found";
      return false;
    }
    if (!std::filesystem::is_regular_file(st)) {
      if (error) *error = "not a regular file";
      return false;
    }
    const uintmax_t rawSize = std::filesystem::file_size(p, ec);
    if (ec) {
      if (error) *error = "cannot read file size: " + ec.message();
      return false;
    }
    if (rawSize > static_cast<uintmax_t>(INT64_MAX)) {
      if (error) *error = "file too large";
      return false;
    }
    size_ = static_cast<int64_t>(rawSize);
    in_.open(p, std::ios::binary);
    if (!in_.is_open()) {
      if (error) *error = "cannot open file";
      return false;
    }
    return true;
  }

  int64_t size() const override { return size_; }

  bool read(int64_t offset, size_t len, std::string* out) const override {
    if (offset < 0 || len > static_cast<size_t>(INT64_MAX)) return false;
    if (static_cast<uint64_t>(offset) > static_cast<uint64_t>(size_) ||
        len > static_cast<size_t>(size_) - static_cast<size_t>(offset)) {
      return false;
    }
    out->resize(len);
    in_.clear();
    in_.seekg(static_cast<std::streamoff>(offset), std::ios::beg);
    if (!in_) return false;
    if (len > 0) {
      in_.read(&(*out)[0], static_cast<std::streamsize>(len));
      if (!in_) return false;
    }
    return true;
  }

 private:
  mutable std::ifstream in_;
  int64_t size_ = 0;
};

// ── Text ────────────────────────────────────────────────────────────────────
// All decoders return UTF-8. Invalid sequences become U+FFFD, matching Swift's
// "String(bytes:encoding:) ?? """ defensiveness (never crash on bad tags).
std::string latin1ToUtf8(const uint8_t* p, size_t len);
std::string utf16ToUtf8(const uint8_t* p, size_t len, bool bigEndian);
std::string sanitizeUtf8(const uint8_t* p, size_t len);
/// GB18030/GBK -> UTF-8 for the "Latin-1 tags that are really GBK" case
/// (Metadata.swift:174-197). Returns "" when the input is not valid GBK.
std::string gbkToUtf8(const uint8_t* p, size_t len);
/// Swift .whitespacesAndNewlines trimming: ASCII whitespace plus the Unicode
/// space/newline set (U+00A0, U+2000-200A, U+2028/2029, U+202F, U+205F, U+3000).
std::string trimWhitespace(const std::string& s);
bool isBlank(const std::string& s);
std::string asciiLower(std::string s);
/// Count of Unicode scalar values (UTF-8), used by the sidecar prefix rule
/// where Swift counted String Characters (Metadata.swift:67).
size_t utf8CodePointCount(const std::string& s);
/// First integer at the start of `s` (after whitespace), else fallback.
int parseLeadingInt(const std::string& s, int fallback = -1);
/// "-7.23 dB" / "+1.50 dB" / "0.987654" / Unicode minus, first number only
/// (Metadata.swift:423-439).
bool parseReplayGainValue(const std::string& raw, double* out);
/// MIME from image magic; empty when unrecognised.
std::string sniffImageMime(const std::string& bytes);
/// Swift `UInt8`-level helpers.
bool isAsciiLetter(uint8_t c);
bool isAsciiDigit(uint8_t c);

// ── ID3v2 ───────────────────────────────────────────────────────────────────
struct Id3Info {
  bool present = false;  // "ID3" header found
  bool parsed = false;   // frame walk completed
  size_t tagBytes = 0;   // total bytes occupied by the tag (for audio offset)
  TagMap tags;
  std::string lyrics;
  Artwork artwork;
  bool hasArtwork = false;
};

/// One ID3v2 string body with its encoding byte (Metadata.swift:171-197).
std::string decodeId3String(const uint8_t* p, size_t len, uint8_t enc);
std::string decodeId3TextFrame(const uint8_t* p, size_t len);
bool decodeId3Txxx(const uint8_t* p, size_t len, std::string* desc, std::string* value);
bool decodeId3Uslt(const uint8_t* p, size_t len, std::string* lyrics);
bool decodeId3Sylt(const uint8_t* p, size_t len, std::string* lrc);
bool decodeId3Apic(const uint8_t* p, size_t len, Artwork* out, int* pictureType = nullptr);
bool parseId3v2(const uint8_t* data, size_t size, Id3Info* out);
/// Bytes occupied by an ID3v2 tag at `p` (10 + declared size), 0 when absent.
/// `size` must be the bytes available at `p`; a tag declared larger is clamped
/// to it, so callers that only read the 10-byte header must use
/// id3TagBytesInFile() instead.
size_t id3TagBytes(const uint8_t* p, size_t size);
/// Total tag bytes from a (possibly only 10-byte) header, clamped to the file.
size_t id3TagBytesInFile(const uint8_t* p, size_t headerSize, int64_t fileSize);

// ── MPEG audio (MP3) ────────────────────────────────────────────────────────
struct MpegFrameHeader {
  bool valid = false;
  int version = 0;         // 1, 2, 25 (2.5)
  int layer = 0;           // 1..3
  int bitrateKbps = 0;     // 0 = free format
  int sampleRate = 0;
  int channels = 0;
  int samplesPerFrame = 0;
  int frameBytes = 0;
};

bool parseMpegFrameHeader(uint32_t header, MpegFrameHeader* out);

struct Mp3Info {
  AudioInfo audio;
  TagMap tags;
  std::string lyrics;
  Artwork artwork;
  bool hasFrame = false;
  bool fromXing = false;
  bool fromVbri = false;
  size_t audioOffset = 0;
};

/// `data`/`size` point at the first byte after any ID3v2 tag; `audioBytes` is
/// how many bytes of audio the file holds (file size minus tag, minus an
/// ID3v1 trailer when present). Frame scanning is bounded to the buffer.
bool parseMp3Audio(const uint8_t* data, size_t size, int64_t audioBytes, Mp3Info* out);

// ── Vorbis comments (FLAC block, Ogg Vorbis/Opus packet) ────────────────────
bool parseVorbisComment(const uint8_t* data, size_t size, TagMap* tags);
bool parseVorbisCommentPacket(const uint8_t* data, size_t size, TagMap* tags);
/// LYRICS, UNSYNCEDLYRICS, UNSYNCED LYRICS in that order (Metadata.swift:474-486).
std::string lyricsFromTags(const TagMap& tags);

// ── FLAC ────────────────────────────────────────────────────────────────────
struct FlacStreamInfo {
  bool valid = false;
  int sampleRate = 0;
  int channels = 0;
  int bitsPerSample = 0;
  uint64_t totalSamples = 0;
  int minBlockSize = 0;
  int maxBlockSize = 0;
};

/// STREAMINFO block body (34 bytes); Metadata.swift had no manual STREAMINFO
/// parser (AVFoundation supplied rate/channels), so this layout is from the
/// FLAC format spec.
bool parseFlacStreamInfo(const uint8_t* p, size_t len, FlacStreamInfo* out);
/// PICTURE block body (Metadata.swift:151-169). Prefers the front cover (type 3).
bool parseFlacPicture(const uint8_t* p, size_t len, Artwork* out, int* pictureType);

struct FlacInfo {
  AudioInfo audio;
  TagMap tags;
  Artwork artwork;
  bool hasArtwork = false;
  size_t audioOffset = 0;
};

/// Walks "fLaC" + metadata blocks. Reads only the blocks it needs.
bool parseFlac(const ByteSource& src, FlacInfo* out);

// ── Ogg (Vorbis / Opus) ─────────────────────────────────────────────────────
struct OggPageHeader {
  uint8_t version = 0;
  uint8_t headerType = 0;
  uint64_t granule = 0;
  uint32_t serial = 0;
  uint32_t sequence = 0;
  uint32_t crc = 0;
  uint8_t segmentCount = 0;
};

bool parseOggPageHeader(const uint8_t* p, size_t len, OggPageHeader* out);
/// Total page bytes (header + segment table + body); 0 when the buffer is too
/// small for the declared page.
size_t oggPageBytes(const uint8_t* p, size_t len, const OggPageHeader& header);
bool parseVorbisIdHeader(const uint8_t* p, size_t len, AudioInfo* out);
bool parseOpusHead(const uint8_t* p, size_t len, AudioInfo* out);

struct OggInfo {
  AudioInfo audio;
  TagMap tags;
  bool hasGranule = false;
};

bool parseOgg(const ByteSource& src, OggInfo* out);

// ── MP4 / M4A (ISO BMFF) ───────────────────────────────────────────────────
struct AtomRef {
  uint32_t type = 0;
  const uint8_t* body = nullptr;
  size_t bodySize = 0;
};

/// Reads one atom from `r`. Handles 64-bit sizes (size == 1) and "to end of
/// buffer" (size == 0). Returns false on truncation/malformed sizes.
bool nextAtom(Reader* r, AtomRef* out);

struct Mp4Info {
  AudioInfo audio;
  TagMap tags;
  std::string lyrics;
  Artwork artwork;
  bool hasArtwork = false;
  bool hasMoov = false;
};

/// Parses the children of a moov atom held in memory (tests feed crafted moov
/// bytes here; the file-level walker hands it the real moov body).
bool parseMp4Moov(const uint8_t* data, size_t size, Mp4Info* out);
/// Locates + reads the moov atom through a ByteSource (it may be at the end of
/// the file, as ffmpeg and iTunes write it) and parses it.
bool parseMp4(const ByteSource& src, Mp4Info* out);
/// True when the head bytes look like an ISO BMFF file (ftyp/styp/moov/...).
bool looksLikeIsoBmff(const uint8_t* head, size_t headSize);

// ── WAV / AIFF ──────────────────────────────────────────────────────────────
struct PcmInfo {
  AudioInfo audio;
  TagMap tags;
  std::string lyrics;
  Artwork artwork;
  bool hasArtwork = false;
};

bool parseWav(const ByteSource& src, PcmInfo* out);
bool parseAiff(const ByteSource& src, PcmInfo* out);
/// 80-bit IEEE 754 extended (AIFF sample rate).
bool decodeExtended80(const uint8_t* p, size_t len, double* out);

// ── ADTS (raw AAC) ──────────────────────────────────────────────────────────
struct AdtsInfo {
  AudioInfo audio;
};

bool parseAdts(const ByteSource& src, AdtsInfo* out);
bool parseAdtsFrameHeader(const uint8_t* p, size_t len, int* sampleRate, int* channels,
                          int* frameBytes);

// ── Shared helpers ──────────────────────────────────────────────────────────
bool looksLikeId3(const uint8_t* p, size_t n);
/// Reads a bounded block from a source into `out`; false when the range is
/// outside the source.
bool readSource(const ByteSource& src, int64_t offset, size_t len, std::string* out);

}  // namespace detail
}  // namespace meta
}  // namespace fp
