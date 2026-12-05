// FreePlayer core — WAV (RIFF) and AIFF/AIFC (FORM) containers.
//
// AVFoundation supplied duration/rate/channels for these; the C++ port reads
// the chunk layout directly. Only the chunks the app needs are parsed:
//   WAV:  "fmt " (format), "data" (duration), LIST/INFO tags, "id3 " tag chunk
//   AIFF: "COMM" (format), "SSND" (duration), NAME/AUTH text, "ID3 " tag chunk
// Everything else is skipped by declared length, so a crafted chunk size can
// never make the walk read out of bounds.
#include <algorithm>
#include <cmath>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

constexpr size_t kMaxListChunkBytes = 16u * 1024u * 1024u;

void stripTrailingNuls(std::string* s) {
  while (!s->empty() && s->back() == '\0') s->pop_back();
}

void setIfNotEmpty(TagMap* tags, const char* key, const std::string& value) {
  const std::string trimmed = trimWhitespace(value);
  if (!trimmed.empty()) (*tags)[key] = trimmed;
}

// LIST chunk with an "INFO" list type: 4-byte tags followed by a NUL-terminated
// string, padded to an even length.
void parseListInfo(const ByteSource& src, int64_t chunkOffset, uint32_t chunkSize, TagMap* tags) {
  if (!tags || chunkSize < 8 || chunkSize > kMaxListChunkBytes) return;
  std::string head;
  if (!src.read(chunkOffset, 4, &head) || head != "INFO") return;
  int64_t pos = chunkOffset + 4;
  const int64_t end = chunkOffset + static_cast<int64_t>(chunkSize);
  size_t steps = 0;
  while (pos + 8 <= end) {
    if (++steps > kMaxWalkSteps) return;
    std::string header;
    if (!src.read(pos, 8, &header)) return;
    const auto* hp = reinterpret_cast<const uint8_t*>(header.data());
    const std::string id(reinterpret_cast<const char*>(hp), 4);
    const uint32_t len = getLe32(hp + 4);
    pos += 8;
    if (static_cast<int64_t>(len) > end - pos) return;
    if (len > 0 && len <= kMaxTagStringBytes) {
      std::string text;
      if (src.read(pos, len, &text)) {
        stripTrailingNuls(&text);
        if (id == "INAM") {
          setIfNotEmpty(tags, "title", text);
        } else if (id == "IART") {
          setIfNotEmpty(tags, "artist", text);
        } else if (id == "IPRD") {
          setIfNotEmpty(tags, "album", text);
        } else if (id == "IGNR") {
          setIfNotEmpty(tags, "genre", text);
        } else if (id == "ICRD") {
          setIfNotEmpty(tags, "year", text);
        }
      }
    }
    pos += static_cast<int64_t>(len) + (len % 2 ? 1 : 0);
  }
}

// A full ID3v2 tag embedded as a chunk ("id3 " in WAV, "ID3 " in AIFF).
void parseId3Chunk(const ByteSource& src, int64_t chunkOffset, uint32_t chunkSize, PcmInfo* out) {
  if (!out || chunkSize < 10 || chunkSize > kMaxId3TagBytes) return;
  std::string tag;
  if (!src.read(chunkOffset, chunkSize, &tag)) return;
  Id3Info info;
  if (!parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info)) return;
  for (const auto& entry : info.tags) out->tags[entry.first] = entry.second;
  if (!info.lyrics.empty()) out->lyrics = info.lyrics;
  if (info.hasArtwork) {
    out->artwork = info.artwork;
    out->hasArtwork = true;
  }
}

}  // namespace

bool decodeExtended80(const uint8_t* p, size_t len, double* out) {
  // 80-bit IEEE 754 extended (AIFF COMM sample rate): sign(1) + exponent(15,
  // bias 16383) + explicit-integer-bit 64-bit mantissa.
  if (!p || len < 10 || !out) return false;
  const uint16_t signExponent = getBe16(p);
  const bool negative = (signExponent & 0x8000) != 0;
  const int exponent = signExponent & 0x7FFF;
  const uint64_t mantissa = getBe64(p + 2);
  if (exponent == 0 && mantissa == 0) {
    *out = 0.0;
    return true;
  }
  if (exponent == 0x7FFF) return false;  // infinity / NaN
  const double value =
      std::ldexp(static_cast<double>(mantissa), exponent - 16383 - 63);
  if (!std::isfinite(value)) return false;
  *out = negative ? -value : value;
  return true;
}

bool parseWav(const ByteSource& src, PcmInfo* out) {
  if (!out) return false;
  *out = PcmInfo{};
  const int64_t fileSize = src.size();
  if (fileSize < 12) return false;
  std::string riff;
  if (!src.read(0, 12, &riff)) return false;
  const auto* rp = reinterpret_cast<const uint8_t*>(riff.data());
  if (std::memcmp(rp, "RIFF", 4) != 0 || std::memcmp(rp + 8, "WAVE", 4) != 0) return false;

  bool haveFmt = false;
  uint16_t channels = 0;
  uint16_t bitsPerSample = 0;
  uint32_t sampleRate = 0;
  uint32_t byteRate = 0;
  int64_t dataBytes = -1;

  // The RIFF size field is unreliable in the wild and may lie; walk chunks
  // until EOF instead (every read is still bounds-checked).
  int64_t pos = 12;
  size_t steps = 0;
  while (pos + 8 <= fileSize) {
    if (++steps > kMaxWalkSteps) break;
    std::string header;
    if (!src.read(pos, 8, &header)) break;
    const auto* hp = reinterpret_cast<const uint8_t*>(header.data());
    const std::string id(reinterpret_cast<const char*>(hp), 4);
    uint32_t size = getLe32(hp + 4);
    pos += 8;
    const int64_t available = fileSize - pos;
    if (static_cast<int64_t>(size) > available) {
      size = static_cast<uint32_t>(std::max<int64_t>(available, 0));  // truncated chunk
    }
    if (id == "fmt " && size >= 16) {
      std::string fmt;
      if (src.read(pos, 16, &fmt)) {
        const auto* fp = reinterpret_cast<const uint8_t*>(fmt.data());
        channels = getLe16(fp + 2);
        sampleRate = getLe32(fp + 4);
        byteRate = getLe32(fp + 8);
        bitsPerSample = getLe16(fp + 14);
        haveFmt = true;
      }
    } else if (id == "data") {
      dataBytes = static_cast<int64_t>(size);
    } else if (id == "LIST") {
      parseListInfo(src, pos, size, &out->tags);
    } else if (id == "id3 " || id == "ID3 ") {
      parseId3Chunk(src, pos, size, out);
    }
    const int64_t next = pos + static_cast<int64_t>(size) + (size % 2 ? 1 : 0);
    if (next <= pos) break;  // zero/negative progress guard
    pos = next;
  }
  if (!haveFmt) return false;

  out->audio.sampleRate = static_cast<int>(sampleRate);
  out->audio.channels = channels;
  out->audio.bitsPerSample = bitsPerSample;
  if (byteRate > 0) out->audio.bitrate = static_cast<int64_t>(byteRate) * 8;
  if (dataBytes > 0) {
    if (byteRate > 0) {
      out->audio.duration = static_cast<double>(dataBytes) / byteRate;
    } else if (sampleRate > 0 && channels > 0 && bitsPerSample > 0) {
      const double bytesPerSecond =
          static_cast<double>(sampleRate) * channels * (bitsPerSample / 8.0);
      if (bytesPerSecond > 0.0) out->audio.duration = dataBytes / bytesPerSecond;
    }
  }
  return true;
}

bool parseAiff(const ByteSource& src, PcmInfo* out) {
  if (!out) return false;
  *out = PcmInfo{};
  const int64_t fileSize = src.size();
  if (fileSize < 12) return false;
  std::string form;
  if (!src.read(0, 12, &form)) return false;
  const auto* fp = reinterpret_cast<const uint8_t*>(form.data());
  if (std::memcmp(fp, "FORM", 4) != 0) return false;
  if (std::memcmp(fp + 8, "AIFF", 4) != 0 && std::memcmp(fp + 8, "AIFC", 4) != 0) return false;

  bool haveComm = false;
  int channels = 0;
  uint32_t sampleFrames = 0;
  int bitsPerSample = 0;
  double sampleRate = 0.0;
  int64_t ssndAudioBytes = -1;

  int64_t pos = 12;
  size_t steps = 0;
  while (pos + 8 <= fileSize) {
    if (++steps > kMaxWalkSteps) break;
    std::string header;
    if (!src.read(pos, 8, &header)) break;
    const auto* hp = reinterpret_cast<const uint8_t*>(header.data());
    const std::string id(reinterpret_cast<const char*>(hp), 4);
    const uint32_t size = getBe32(hp + 4);
    pos += 8;
    int64_t chunkSize = size;
    const int64_t available = fileSize - pos;
    if (chunkSize > available) chunkSize = available;  // truncated chunk
    if (id == "COMM" && chunkSize >= 18) {
      std::string comm;
      if (src.read(pos, 18, &comm)) {
        const auto* cp = reinterpret_cast<const uint8_t*>(comm.data());
        channels = getBe16(cp);
        sampleFrames = getBe32(cp + 2);
        bitsPerSample = getBe16(cp + 6);
        double rate = 0.0;
        if (decodeExtended80(cp + 8, 10, &rate) && rate > 0.0) {
          sampleRate = rate;
          haveComm = true;
        }
      }
    } else if (id == "SSND" && chunkSize >= 8) {
      // SSND: offset(4) + blockSize(4) + audio bytes.
      ssndAudioBytes = chunkSize - 8;
    } else if (id == "NAME") {
      if (chunkSize > 0 && chunkSize <= static_cast<int64_t>(kMaxTagStringBytes)) {
        std::string text;
        if (src.read(pos, static_cast<size_t>(chunkSize), &text)) {
          stripTrailingNuls(&text);
          setIfNotEmpty(&out->tags, "title", text);
        }
      }
    } else if (id == "AUTH") {
      if (chunkSize > 0 && chunkSize <= static_cast<int64_t>(kMaxTagStringBytes)) {
        std::string text;
        if (src.read(pos, static_cast<size_t>(chunkSize), &text)) {
          stripTrailingNuls(&text);
          setIfNotEmpty(&out->tags, "artist", text);
        }
      }
    } else if (id == "ID3 " || id == "id3 ") {
      if (chunkSize <= static_cast<int64_t>(kMaxId3TagBytes)) {
        parseId3Chunk(src, pos, static_cast<uint32_t>(chunkSize), out);
      }
    }
    const int64_t next = pos + chunkSize + (chunkSize % 2 ? 1 : 0);
    if (next <= pos) break;
    pos = next;
  }
  if (!haveComm) return false;

  out->audio.sampleRate = static_cast<int>(sampleRate + 0.5);
  out->audio.channels = channels;
  out->audio.bitsPerSample = bitsPerSample;
  out->audio.totalSamples = sampleFrames;
  if (sampleRate > 0) {
    if (sampleFrames > 0) {
      out->audio.duration = static_cast<double>(sampleFrames) / sampleRate;
    } else if (ssndAudioBytes > 0 && channels > 0 && bitsPerSample > 0) {
      const double bytesPerSecond =
          sampleRate * channels * (bitsPerSample / 8.0);
      if (bytesPerSecond > 0.0) out->audio.duration = ssndAudioBytes / bytesPerSecond;
    }
    if (channels > 0 && bitsPerSample > 0) {
      out->audio.bitrate =
          static_cast<int64_t>(std::llround(sampleRate * channels * bitsPerSample));
    }
  }
  return true;
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
