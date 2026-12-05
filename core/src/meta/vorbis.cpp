// FreePlayer core — Vorbis comments and Ogg (Vorbis/Opus) streams.
//
// Metadata.swift:114-149 parsed the VORBIS_COMMENT body shared by FLAC; Ogg
// files were not readable by AVFoundation at all (Metadata.swift:455-463 says so
// explicitly), so this file also walks Ogg pages, reads the codec headers and
// derives duration from the last page's granule position.
#include <algorithm>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

constexpr size_t kMaxOggPageBytes = 27 + 255 + 255 * 255;  // 65307
constexpr size_t kMaxOggPacketBytes = kMaxTagStringBytes;
constexpr size_t kMaxGranuleHops = 8;

// Recovers the granule position of the last complete page. Walks backwards from
// EOF so a large file is never scanned front to back just for the duration.
bool findLastGranule(const ByteSource& src, uint64_t* granule) {
  const int64_t fileSize = src.size();
  if (fileSize < 27 || !granule) return false;
  const size_t tailLen =
      static_cast<size_t>(std::min<int64_t>(fileSize, static_cast<int64_t>(kMaxOggTailBytes)));
  std::string tail;
  if (!src.read(fileSize - static_cast<int64_t>(tailLen), tailLen, &tail)) return false;
  const auto* p = reinterpret_cast<const uint8_t*>(tail.data());

  int64_t boundary = fileSize;  // end offset of the page we are looking for
  for (size_t hop = 0; hop < kMaxGranuleHops; ++hop) {
    bool foundPage = false;
    for (size_t i = tailLen; i-- > 0;) {
      if (i + 27 > tailLen) continue;
      if (!(p[i] == 'O' && p[i + 1] == 'g' && p[i + 2] == 'g' && p[i + 3] == 'S')) continue;
      const int64_t start = fileSize - static_cast<int64_t>(tailLen) + static_cast<int64_t>(i);
      if (start >= boundary) continue;
      OggPageHeader header;
      if (!parseOggPageHeader(p + i, tailLen - i, &header)) continue;
      const size_t bytes = oggPageBytes(p + i, tailLen - i, header);
      if (bytes == 0) continue;
      if (start + static_cast<int64_t>(bytes) != boundary) continue;
      foundPage = true;
      if (header.granule != UINT64_MAX) {
        *granule = header.granule;
        return true;
      }
      // The last page holds no completed packet: step to the previous one.
      boundary = start;
      break;
    }
    if (!foundPage) break;
  }

  // Fallback: accept the last complete page in the tail even when trailing
  // garbage means it does not end exactly at EOF.
  for (size_t i = tailLen; i-- > 0;) {
    if (i + 27 > tailLen) continue;
    if (!(p[i] == 'O' && p[i + 1] == 'g' && p[i + 2] == 'g' && p[i + 3] == 'S')) continue;
    OggPageHeader header;
    if (!parseOggPageHeader(p + i, tailLen - i, &header)) continue;
    if (oggPageBytes(p + i, tailLen - i, header) == 0) continue;
    if (header.granule != UINT64_MAX) {
      *granule = header.granule;
      return true;
    }
  }
  return false;
}

}  // namespace

bool parseVorbisComment(const uint8_t* data, size_t size, TagMap* tags) {
  // Metadata.swift:114-149: vendor string (4-byte LE length + bytes), 4-byte
  // LE comment count, then length-prefixed "KEY=value" entries. Bounded by the
  // bytes present, never by the declared count (a crafted block may claim
  // 0xFFFFFFFF comments over a short body).
  if (!data || !tags) return false;
  Reader r(data, size);
  uint32_t vendorLen = 0;
  if (!r.u32le(&vendorLen)) return false;
  if (vendorLen > kMaxTagStringBytes || vendorLen > r.remaining()) return false;
  if (!r.skip(vendorLen)) return false;
  uint32_t count = 0;
  if (!r.u32le(&count)) return false;
  const size_t entries = std::min<size_t>(count, kMaxCommentEntries);
  for (size_t i = 0; i < entries; ++i) {
    if (r.remaining() < 4) break;
    uint32_t len = 0;
    if (!r.u32le(&len)) break;
    if (len > kMaxTagStringBytes || len > r.remaining()) break;  // truncated entry
    std::string entry;
    if (!r.string(len, &entry)) break;
    const size_t eq = entry.find('=');
    if (eq == std::string::npos) continue;
    const std::string key = asciiLower(trimWhitespace(entry.substr(0, eq)));
    const std::string value = trimWhitespace(entry.substr(eq + 1));
    if (key.empty() || value.empty()) continue;
    (*tags)[key] = value;
    if (tags->size() > kMaxTagMapEntries) break;
  }
  return !tags->empty();
}

bool parseVorbisCommentPacket(const uint8_t* data, size_t size, TagMap* tags) {
  // Vorbis comment packet carries a 7-byte packet header ("\x03vorbis"); Opus
  // uses the 8-byte "OpusTags" magic. The trailing framing bit is ignored.
  if (!data || size < 8) return false;
  if (data[0] == 0x03 && std::memcmp(data + 1, "vorbis", 6) == 0) {
    return parseVorbisComment(data + 7, size - 7, tags);
  }
  if (std::memcmp(data, "OpusTags", 8) == 0) {
    return parseVorbisComment(data + 8, size - 8, tags);
  }
  return false;
}

std::string lyricsFromTags(const TagMap& tags) {
  // Metadata.swift:474-486: LYRICS wins over UNSYNCEDLYRICS (foobar2000) and
  // "UNSYNCED LYRICS"; blank values are not lyrics.
  static const char* const kLyricsKeys[] = {"lyrics", "unsyncedlyrics", "unsynced lyrics"};
  for (const char* key : kLyricsKeys) {
    const auto it = tags.find(key);
    if (it == tags.end()) continue;
    if (isBlank(it->second)) continue;
    return it->second;
  }
  return "";
}

bool parseOggPageHeader(const uint8_t* p, size_t len, OggPageHeader* out) {
  // Ogg page header: "OggS", version(1), header type(1), granule(8 LE),
  // serial(4 LE), sequence(4 LE), CRC(4 LE), segment count(1), lacing table.
  if (!p || len < 27 || !out) return false;
  if (std::memcmp(p, "OggS", 4) != 0) return false;
  if (p[4] != 0) return false;  // stream structure version must be 0
  *out = OggPageHeader{};
  out->version = p[4];
  out->headerType = p[5];
  out->granule = getLe64(p + 6);
  out->serial = getLe32(p + 14);
  out->sequence = getLe32(p + 18);
  out->crc = getLe32(p + 22);
  out->segmentCount = p[26];
  return true;
}

size_t oggPageBytes(const uint8_t* p, size_t len, const OggPageHeader& header) {
  const size_t headerLen = 27 + static_cast<size_t>(header.segmentCount);
  if (!p || len < headerLen) return 0;
  size_t bodyLen = 0;
  for (size_t i = 0; i < header.segmentCount; ++i) bodyLen += p[27 + i];
  if (bodyLen > len - headerLen) return 0;
  return headerLen + bodyLen;
}

bool parseVorbisIdHeader(const uint8_t* p, size_t len, AudioInfo* out) {
  // "\x01vorbis", version(4 LE), channels(1), sample rate(4 LE),
  // bitrate max/nominal/min (4 LE each), blocksize(1), framing(1).
  if (!p || len < 16 || !out) return false;
  if (p[0] != 0x01 || std::memcmp(p + 1, "vorbis", 6) != 0) return false;
  const uint8_t channels = p[11];
  const uint32_t sampleRate = getLe32(p + 12);
  if (channels == 0 || sampleRate == 0) return false;
  out->channels = channels;
  out->sampleRate = static_cast<int>(sampleRate);
  return true;
}

bool parseOpusHead(const uint8_t* p, size_t len, AudioInfo* out) {
  // "OpusHead", version(1), channels(1), pre-skip(2 LE), input sample rate(4 LE),
  // output gain(2 LE), mapping family(1) + mapping table. The decoder always
  // outputs 48 kHz, which is also the granule rate used for duration.
  if (!p || len < 12 || !out) return false;
  if (std::memcmp(p, "OpusHead", 8) != 0) return false;
  const uint8_t channels = p[9];
  if (channels == 0) return false;
  out->channels = channels;
  out->sampleRate = 48000;
  out->bitsPerSample = 16;
  return true;
}

bool parseOgg(const ByteSource& src, OggInfo* out) {
  if (!out) return false;
  *out = OggInfo{};
  const int64_t fileSize = src.size();
  if (fileSize < 27) return false;

  enum class Codec { Unknown, Vorbis, Opus };
  Codec codec = Codec::Unknown;
  int64_t pos = 0;
  uint32_t streamSerial = 0;
  bool haveSerial = false;
  size_t pageCount = 0;
  size_t packetIndex = 0;
  std::string packet;  // packet being assembled across pages

  while (pos + 27 <= fileSize && pageCount < 64 && packetIndex < 2) {
    const size_t probeLen = static_cast<size_t>(
        std::min<int64_t>(fileSize - pos, static_cast<int64_t>(kMaxOggPageBytes)));
    std::string headerBuf;
    if (!src.read(pos, probeLen, &headerBuf) || headerBuf.size() < 27) break;
    OggPageHeader header;
    if (!parseOggPageHeader(reinterpret_cast<const uint8_t*>(headerBuf.data()), headerBuf.size(),
                            &header)) {
      break;
    }
    if (!haveSerial) {
      streamSerial = header.serial;
      haveSerial = true;
    } else if (header.serial != streamSerial) {
      break;  // multiplexed/chained stream: only the first logical stream is read
    }
    const size_t headerLen = 27 + static_cast<size_t>(header.segmentCount);
    if (headerBuf.size() < headerLen) break;
    size_t bodyLen = 0;
    for (size_t i = 0; i < header.segmentCount; ++i) {
      bodyLen += static_cast<size_t>(headerBuf[27 + i]);
    }
    const size_t pageBytes = headerLen + bodyLen;
    if (static_cast<int64_t>(pageBytes) > fileSize - pos) break;
    std::string page;
    if (!src.read(pos, pageBytes, &page)) break;
    ++pageCount;

    const auto* pageBytesPtr = reinterpret_cast<const uint8_t*>(page.data());
    size_t consumed = 0;
    for (size_t segment = 0; segment < header.segmentCount && packetIndex < 2; ++segment) {
      const size_t lace = pageBytesPtr[27 + segment];
      if (lace > page.size() - headerLen - consumed) break;  // malformed lacing
      if (packet.size() + lace > kMaxOggPacketBytes) {
        packet.clear();
        break;
      }
      packet.append(reinterpret_cast<const char*>(pageBytesPtr) + headerLen + consumed, lace);
      consumed += lace;
      if (lace < 255) {
        // A lacing value below 255 terminates the packet.
        const auto* packetData = reinterpret_cast<const uint8_t*>(packet.data());
        const size_t packetSize = packet.size();
        if (packetIndex == 0) {
          if (packetSize >= 7 && packetData[0] == 0x01 &&
              std::memcmp(packetData + 1, "vorbis", 6) == 0) {
            codec = Codec::Vorbis;
            parseVorbisIdHeader(packetData, packetSize, &out->audio);
          } else if (packetSize >= 8 && std::memcmp(packetData, "OpusHead", 8) == 0) {
            codec = Codec::Opus;
            parseOpusHead(packetData, packetSize, &out->audio);
          } else {
            return false;  // unsupported Ogg codec (Theora, Speex, FLAC-in-Ogg, ...)
          }
        } else if (packetIndex == 1) {
          TagMap tags;
          if (parseVorbisCommentPacket(packetData, packetSize, &tags)) {
            out->tags = std::move(tags);
          }
        }
        ++packetIndex;
        packet.clear();
      }
    }
    pos += static_cast<int64_t>(pageBytes);
  }
  if (codec == Codec::Unknown) return false;

  uint64_t granule = 0;
  if (findLastGranule(src, &granule)) {
    out->hasGranule = true;
    const int rate = codec == Codec::Opus ? 48000 : out->audio.sampleRate;
    if (rate > 0 && granule > 0) {
      out->audio.duration = static_cast<double>(granule) / rate;
    }
  }
  return true;
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
