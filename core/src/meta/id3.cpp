// FreePlayer core — ID3v2.3/2.4 frames and MPEG audio (MP3) stream facts.
//
// Direct port of Metadata.swift:290-408 (tag framing), 171-288 (frame payload
// decoding) and 410-470 (ReplayGain). AVFoundation used to supply duration /
// bitrate / sample rate / channels / artwork for MP3; the MPEG frame header and
// Xing/VBRI headers replace it.
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

// Metadata.swift:208-221. UTF-16 bodies terminate on a 2-byte NUL, so scanning
// byte-wise would stop at the high byte of any ASCII UTF-16 character.
void skipTerminator(const uint8_t* p, size_t len, size_t* i, uint8_t enc) {
  if (enc == 1 || enc == 2) {
    while (*i + 1 < len) {
      if (p[*i] == 0 && p[*i + 1] == 0) {
        *i += 2;
        return;
      }
      *i += 2;
    }
    *i = len;
    return;
  }
  while (*i < len) {
    if (p[*i] == 0) {
      ++*i;
      return;
    }
    ++*i;
  }
}

size_t terminatorBytes(uint8_t enc) { return (enc == 1 || enc == 2) ? 2 : 1; }

bool validFrameIdByte(uint8_t b) {
  // Metadata.swift:323-325: A-Z 0-9 (the ID3v2 frame-ID alphabet).
  return (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9');
}

bool looksLikeFrameStart(const uint8_t* data, size_t end, size_t q) {
  // Metadata.swift:326-341.
  if (q >= end) return true;  // exactly at the end is fine
  if (data[q] == 0) {
    // Padding must be zeros all the way to the end; four zero bytes in the
    // middle of a header are not padding.
    for (size_t r = q; r < end; ++r) {
      if (data[r] != 0) return false;
    }
    return true;
  }
  if (q + 4 > end) return false;
  return validFrameIdByte(data[q]) && validFrameIdByte(data[q + 1]) &&
         validFrameIdByte(data[q + 2]) && validFrameIdByte(data[q + 3]);
}

void applyTextFrame(const char* id, std::string value, TagMap* tags) {
  if (value.empty()) return;
  if (std::strcmp(id, "TIT2") == 0) {
    (*tags)["title"] = value;
  } else if (std::strcmp(id, "TPE1") == 0) {
    (*tags)["artist"] = value;
  } else if (std::strcmp(id, "TALB") == 0) {
    (*tags)["album"] = value;
  } else if (std::strcmp(id, "TYER") == 0 || std::strcmp(id, "TDRC") == 0) {
    (*tags)["year"] = value;
  } else if (std::strcmp(id, "TCON") == 0) {
    (*tags)["genre"] = value;
  } else if (std::strcmp(id, "TRCK") == 0) {
    (*tags)["track"] = value;
  } else if (std::strcmp(id, "TPOS") == 0) {
    (*tags)["disc"] = value;
  }
}

}  // namespace

std::string decodeId3String(const uint8_t* p, size_t len, uint8_t enc) {
  // Metadata.swift:171-197: 0=ISO-8859-1, 1=UTF-16 w/ BOM, 2=UTF-16BE, 3=UTF-8.
  if (!p || len == 0) return "";

  if (enc == 0) {
    size_t high = 0;
    for (size_t i = 0; i < len; ++i) {
      if (p[i] > 0x7F) ++high;
    }
    if (high * 10 > len * 3) {
      // Mostly high bytes: the body is probably not Latin-1. Taggers write
      // UTF-8 in a Latin-1 frame often enough to try it first; GBK for Chinese
      // downloaders is the other common case (Metadata.swift:180-186).
      const std::string asUtf8 = sanitizeUtf8(p, len);
      static const char kReplacement[] = "\xEF\xBF\xBD";
      if (asUtf8.find(kReplacement) == std::string::npos) return asUtf8;
      const std::string gbk = gbkToUtf8(p, len);
      if (!gbk.empty()) return gbk;
    }
    size_t n = len;
    while (n > 0 && p[n - 1] == 0) --n;
    return latin1ToUtf8(p, n);
  }

  if (enc == 1) {
    size_t n = len;
    // Swift strips ONE trailing UTF-16 NUL pair (Metadata.swift:190); strip all
    // of them instead so a padded frame cannot leak NULs into a title.
    while (n >= 2 && p[n - 1] == 0 && p[n - 2] == 0) n -= 2;
    bool bigEndian = false;
    size_t start = 0;
    if (n >= 2 && p[0] == 0xFE && p[1] == 0xFF) {
      bigEndian = true;
      start = 2;
    } else if (n >= 2 && p[0] == 0xFF && p[1] == 0xFE) {
      bigEndian = false;
      start = 2;
    }
    return utf16ToUtf8(p + start, n - start, bigEndian);
  }

  if (enc == 2) {
    size_t n = len;
    while (n >= 2 && p[n - 1] == 0 && p[n - 2] == 0) n -= 2;
    return utf16ToUtf8(p, n, true);
  }

  size_t n = len;
  while (n > 0 && p[n - 1] == 0) --n;
  return sanitizeUtf8(p, n);
}

std::string decodeId3TextFrame(const uint8_t* p, size_t len) {
  // Metadata.swift:199-203: encoding byte + text.
  if (!p || len <= 1) return "";
  return trimWhitespace(decodeId3String(p + 1, len - 1, p[0]));
}

bool decodeId3Txxx(const uint8_t* p, size_t len, std::string* desc, std::string* value) {
  // Metadata.swift:237-256: encoding | content descriptor (terminated) | value.
  if (!p || len <= 1 || !desc || !value) return false;
  const uint8_t enc = p[0];
  size_t i = 1;
  const size_t descStart = i;
  skipTerminator(p, len, &i, enc);
  const size_t termLen = terminatorBytes(enc);
  size_t descEnd = i >= termLen ? i - termLen : descStart;
  if (descEnd < descStart) descEnd = descStart;
  *desc = trimWhitespace(decodeId3String(p + descStart, descEnd - descStart, enc));
  if (i >= len) return false;  // no value after the descriptor
  *value = trimWhitespace(decodeId3String(p + i, len - i, enc));
  return true;
}

bool decodeId3Uslt(const uint8_t* p, size_t len, std::string* lyrics) {
  // Metadata.swift:223-235: encoding | language(3) | descriptor (terminated) |
  // lyrics.
  if (!p || len <= 5 || !lyrics) return false;
  const uint8_t enc = p[0];
  size_t i = 4;
  skipTerminator(p, len, &i, enc);
  if (i >= len) return false;
  const std::string text = trimWhitespace(decodeId3String(p + i, len - i, enc));
  if (text.empty()) return false;
  *lyrics = text;
  return true;
}

bool decodeId3Sylt(const uint8_t* p, size_t len, std::string* lrc) {
  // Metadata.swift:258-288: encoding | language(3) | timestamp format(1) |
  // content type(1) | descriptor (terminated) | (text (terminated) + u32 BE
  // timestamp in the declared format)*. Rendered as LRC so the player's
  // existing sidecar parser handles embedded and sidecar lyrics identically.
  if (!p || len <= 6 || !lrc) return false;
  const uint8_t enc = p[0];
  size_t i = 6;
  skipTerminator(p, len, &i, enc);
  std::string out;
  size_t lines = 0;
  while (i + 4 <= len) {
    const size_t start = i;
    skipTerminator(p, len, &i, enc);
    const size_t termLen = terminatorBytes(enc);
    size_t end = i >= termLen ? i - termLen : start;
    if (end < start) end = start;
    if (i + 4 > len) break;
    const uint32_t ms = getBe32(p + i);
    i += 4;
    std::string text = trimWhitespace(decodeId3String(p + start, end - start, enc));
    std::replace(text.begin(), text.end(), '\n', ' ');
    text = trimWhitespace(text);
    if (text.empty()) continue;
    const int total = static_cast<int>(ms / 1000);
    const int centis = static_cast<int>((ms % 1000) / 10);
    char stamp[32];
    std::snprintf(stamp, sizeof(stamp), "[%02d:%02d.%02d]", total / 60, total % 60, centis);
    if (!out.empty()) out.push_back('\n');
    out += stamp;
    out += text;
    if (++lines >= 10000) break;  // bound a crafted frame's output
  }
  if (out.empty()) return false;
  *lrc = out;
  return true;
}

bool decodeId3Apic(const uint8_t* p, size_t len, Artwork* out, int* pictureType) {
  // APIC: encoding | MIME (Latin-1, NUL terminated) | picture type(1) |
  // description (terminated per encoding) | encoded picture bytes.
  // Metadata.swift deliberately did not parse this (AVFoundation exposed the
  // artwork); the layout is from the ID3v2.3/2.4 spec.
  if (!p || len < 4 || !out) return false;
  const uint8_t enc = p[0];
  size_t i = 1;
  size_t mimeEnd = i;
  while (mimeEnd < len && p[mimeEnd] != 0) ++mimeEnd;
  if (mimeEnd >= len) return false;  // unterminated MIME
  const std::string mime = trimWhitespace(latin1ToUtf8(p + i, mimeEnd - i));
  i = mimeEnd + 1;
  if (i >= len) return false;
  const int type = p[i];
  ++i;
  skipTerminator(p, len, &i, enc);
  if (i > len) return false;
  const size_t dataLen = len - i;
  if (dataLen == 0 || dataLen > kMaxArtworkBytes) return false;
  out->bytes.assign(reinterpret_cast<const char*>(p + i), dataLen);
  out->mime = mime;
  if (out->mime.empty()) out->mime = sniffImageMime(out->bytes);
  if (pictureType) *pictureType = type;
  return true;
}

size_t id3TagBytes(const uint8_t* p, size_t size) {
  if (!p || size < 10 || !looksLikeId3(p, size)) return 0;
  const uint32_t declared = getSynchsafe32(p + 6);
  const size_t total = 10 + static_cast<size_t>(declared);
  // A tag that claims more bytes than the file holds runs to EOF.
  return total > size ? size : total;
}

size_t id3TagBytesInFile(const uint8_t* p, size_t headerSize, int64_t fileSize) {
  if (!p || headerSize < 10 || fileSize <= 0 || !looksLikeId3(p, headerSize)) return 0;
  const uint64_t total = 10ull + static_cast<uint64_t>(getSynchsafe32(p + 6));
  if (total > static_cast<uint64_t>(fileSize)) return static_cast<size_t>(fileSize);
  return static_cast<size_t>(total);
}

bool parseId3v2(const uint8_t* data, size_t size, Id3Info* out) {
  // Metadata.swift:292-408.
  if (!out) return false;
  *out = Id3Info{};
  if (!data || size < 10 || !looksLikeId3(data, size)) return false;
  out->present = true;
  out->tagBytes = id3TagBytes(data, size);

  const uint8_t version = data[3];
  const uint8_t flags = data[5];
  const size_t end = out->tagBytes;
  // Swift only understands v2.3/v2.4 (Metadata.swift:298-299); the tag size is
  // still reported so MP3 audio starts at the right offset.
  if (version != 3 && version != 4) return true;

  const uint32_t declared = getSynchsafe32(data + 6);
  const uint32_t tagSize = static_cast<uint32_t>(std::min<size_t>(
      declared, size > 10 ? size - 10 : static_cast<size_t>(0)));

  size_t pos = 10;
  // The extended-header flag lives in the MAIN 10-byte header (byte 5).
  if ((flags & 0x40) != 0) {
    if (pos + 4 > end) return true;  // malformed: tag unreadable, audio offset kept
    const uint32_t rawSize = version == 4 ? getSynchsafe32(data + pos) : getBe32(data + pos);
    if (rawSize == 0 || rawSize > tagSize) return true;
    size_t candidates[2];
    if (version == 4) {
      candidates[0] = rawSize;      // counts itself (spec)
      candidates[1] = rawSize + 4;  // some writers exclude the size field
    } else {
      candidates[0] = rawSize + 4;  // v2.3: size excludes itself (spec)
      candidates[1] = rawSize;
    }
    bool haveSkip = false;
    size_t skip = 0;
    for (const size_t candidate : candidates) {
      if (candidate >= 4 && pos + candidate <= end &&
          looksLikeFrameStart(data, end, pos + candidate)) {
        skip = candidate;
        haveSkip = true;
        break;
      }
    }
    if (!haveSkip) skip = rawSize + 4;  // spec shape as the fallback
    if (pos + skip > end) return true;  // malformed
    pos += skip;
  }

  int pictureType = -1;
  size_t steps = 0;
  while (pos + 10 <= end) {
    if (++steps > kMaxWalkSteps) break;
    const uint8_t* header = data + pos;
    if (header[0] == 0) break;  // padding starts with a zero frame ID
    char id[5] = {static_cast<char>(header[0]), static_cast<char>(header[1]),
                  static_cast<char>(header[2]), static_cast<char>(header[3]), 0};
    const uint32_t frameSize = version == 4 ? getSynchsafe32(header + 4) : getBe32(header + 4);
    const size_t body = pos + 10;
    if (static_cast<size_t>(frameSize) > end - body) break;  // frame runs past the tag
    const uint8_t* payload = data + body;
    if (frameSize > 0) {
      if (std::strcmp(id, "USLT") == 0) {
        std::string text;
        if (decodeId3Uslt(payload, frameSize, &text)) out->lyrics = text;
      } else if (std::strcmp(id, "SYLT") == 0) {
        // Unsynced lyrics win when both frames are present (Metadata.swift:373-377).
        if (out->lyrics.empty()) {
          std::string text;
          if (decodeId3Sylt(payload, frameSize, &text)) out->lyrics = text;
        }
      } else if (std::strcmp(id, "APIC") == 0) {
        Artwork art;
        int type = -1;
        if (decodeId3Apic(payload, frameSize, &art, &type) &&
            (!out->hasArtwork || (type == 3 && pictureType != 3))) {
          // Prefer the front cover (type 3), else keep the first picture.
          out->artwork = art;
          out->hasArtwork = true;
          pictureType = type;
        }
      } else if (std::strcmp(id, "TXXX") == 0) {
        // ReplayGain lives in user-defined text frames; keep the same lowercase
        // keys the Vorbis parser produces so one reader covers both formats
        // (Metadata.swift:378-389).
        std::string desc;
        std::string value;
        if (decodeId3Txxx(payload, frameSize, &desc, &value) && !value.empty()) {
          const std::string key = asciiLower(desc);
          if (key == "replaygain_track_gain") {
            out->tags[key] = value;
          } else if (key == "replaygain_track_peak") {
            out->tags[key] = value;
          }
        }
      } else if (id[0] == 'T') {
        applyTextFrame(id, decodeId3TextFrame(payload, frameSize), &out->tags);
      }
    }
    pos = body + frameSize;
  }
  out->parsed = true;
  return true;
}

// ── MPEG audio ──────────────────────────────────────────────────────────────
namespace {

const int kBitratesV1L1[16] = {0, 32, 64, 96, 128, 160, 192, 224,
                               256, 288, 320, 352, 384, 416, 448, 0};
const int kBitratesV1L2[16] = {0, 32, 48, 56, 64, 80, 96, 112,
                               128, 160, 192, 224, 256, 320, 384, 0};
const int kBitratesV1L3[16] = {0, 32, 40, 48, 56, 64, 80, 96,
                               112, 128, 160, 192, 224, 256, 320, 0};
const int kBitratesV2L1[16] = {0, 32, 48, 56, 64, 80, 96, 112,
                               128, 144, 160, 176, 192, 224, 256, 0};
const int kBitratesV2L23[16] = {0, 8, 16, 24, 32, 40, 48, 56,
                                64, 80, 96, 112, 128, 144, 160, 0};
const int kSampleRatesV1[3] = {44100, 48000, 32000};
const int kSampleRatesV2[3] = {22050, 24000, 16000};
const int kSampleRatesV25[3] = {11025, 12000, 8000};

int bitrateFor(int version, int layer, int index) {
  if (index <= 0 || index >= 15) return 0;
  if (version == 1) {
    if (layer == 1) return kBitratesV1L1[index];
    if (layer == 2) return kBitratesV1L2[index];
    return kBitratesV1L3[index];
  }
  if (layer == 1) return kBitratesV2L1[index];
  return kBitratesV2L23[index];
}

}  // namespace

bool parseMpegFrameHeader(uint32_t header, MpegFrameHeader* out) {
  // ISO/IEC 11172-3 / 13818-3 frame header.
  if (!out) return false;
  *out = MpegFrameHeader{};
  if ((header & 0xFFE00000u) != 0xFFE00000u) return false;
  const int versionBits = static_cast<int>((header >> 19) & 0x3);  // 0=2.5,2=2,3=1
  const int layerBits = static_cast<int>((header >> 17) & 0x3);    // 1=III,2=II,3=I
  const int bitrateIndex = static_cast<int>((header >> 12) & 0xF);
  const int sampleRateIndex = static_cast<int>((header >> 10) & 0x3);
  const int padding = static_cast<int>((header >> 9) & 0x1);
  const int mode = static_cast<int>((header >> 6) & 0x3);
  if (versionBits == 1 || layerBits == 0) return false;  // reserved
  if (bitrateIndex == 0xF || sampleRateIndex == 3) return false;
  out->valid = true;
  out->version = versionBits == 3 ? 1 : (versionBits == 2 ? 2 : 25);
  out->layer = layerBits == 3 ? 1 : (layerBits == 2 ? 2 : 3);
  out->sampleRate = out->version == 1 ? kSampleRatesV1[sampleRateIndex]
                                     : (out->version == 2 ? kSampleRatesV2[sampleRateIndex]
                                                          : kSampleRatesV25[sampleRateIndex]);
  out->bitrateKbps = bitrateFor(out->version, out->layer, bitrateIndex);
  out->channels = mode == 3 ? 1 : 2;
  if (out->layer == 1) {
    out->samplesPerFrame = 384;
  } else if (out->layer == 2) {
    out->samplesPerFrame = 1152;
  } else {
    out->samplesPerFrame = out->version == 1 ? 1152 : 576;
  }
  if (out->bitrateKbps > 0 && out->sampleRate > 0) {
    if (out->layer == 1) {
      out->frameBytes = (12 * out->bitrateKbps * 1000 / out->sampleRate + padding) * 4;
    } else if (out->layer == 2) {
      out->frameBytes = 144 * out->bitrateKbps * 1000 / out->sampleRate + padding;
    } else {
      const int factor = out->version == 1 ? 144 : 72;
      out->frameBytes = factor * out->bitrateKbps * 1000 / out->sampleRate + padding;
    }
  }
  return true;
}

bool parseMp3Audio(const uint8_t* data, size_t size, int64_t audioBytes, Mp3Info* out) {
  if (!out) return false;
  *out = Mp3Info{};
  if (!data || size < 4) return false;

  // Find the first plausible frame. Requiring the *next* frame to parse too
  // (when it is inside the probe buffer) rejects a stray 0xFF byte in padding
  // or an embedded image.
  size_t frameStart = static_cast<size_t>(-1);
  MpegFrameHeader frame;
  const size_t limit = std::min(size, kMaxMp3ProbeBytes);
  for (size_t i = 0; i + 4 <= limit; ++i) {
    if (data[i] != 0xFF) continue;
    MpegFrameHeader candidate;
    if (!parseMpegFrameHeader(getBe32(data + i), &candidate)) continue;
    if (candidate.frameBytes < 4 || candidate.samplesPerFrame <= 0) continue;
    if (i + candidate.frameBytes + 4 <= size) {
      MpegFrameHeader next;
      if (!parseMpegFrameHeader(getBe32(data + i + candidate.frameBytes), &next)) continue;
    }
    frameStart = i;
    frame = candidate;
    break;
  }
  if (frameStart == static_cast<size_t>(-1)) return false;

  out->hasFrame = true;
  out->audioOffset = frameStart;
  out->audio.sampleRate = frame.sampleRate;
  out->audio.channels = frame.channels;

  // Xing/Info: the frame's audio payload starts after the MPEG1/2 side info.
  const int sideInfo =
      frame.version == 1 ? (frame.channels == 1 ? 17 : 32) : (frame.channels == 1 ? 9 : 17);
  const size_t xingPos = frameStart + 4 + static_cast<size_t>(sideInfo);
  uint64_t frameCount = 0;
  bool haveFrames = false;
  uint64_t streamBytes = 0;

  if (xingPos + 8 <= size &&
      (std::memcmp(data + xingPos, "Xing", 4) == 0 || std::memcmp(data + xingPos, "Info", 4) == 0)) {
    out->fromXing = true;
    const uint32_t flags = getBe32(data + xingPos + 4);
    size_t q = xingPos + 8;
    if ((flags & 0x1) != 0 && q + 4 <= size) {
      frameCount = getBe32(data + q);
      q += 4;
      haveFrames = frameCount > 0;
    }
    if ((flags & 0x2) != 0 && q + 4 <= size) {
      streamBytes = getBe32(data + q);
      q += 4;
    }
  } else if (frameStart + 36 + 18 <= size && std::memcmp(data + frameStart + 36, "VBRI", 4) == 0) {
    // Fraunhofer VBRI header sits 36 bytes after the frame header.
    out->fromVbri = true;
    streamBytes = getBe32(data + frameStart + 36 + 10);
    frameCount = getBe32(data + frameStart + 36 + 14);
    haveFrames = frameCount > 0;
  }

  if (haveFrames && frame.samplesPerFrame > 0 && frame.sampleRate > 0) {
    out->audio.duration =
        static_cast<double>(frameCount) * frame.samplesPerFrame / frame.sampleRate;
    if (streamBytes > 0) {
      // VBR: the header states the exact audio payload size.
      out->audio.bitrate =
          static_cast<int64_t>(std::llround(static_cast<double>(streamBytes) * 8.0 /
                                            out->audio.duration));
    } else if (frame.bitrateKbps > 0) {
      out->audio.bitrate = static_cast<int64_t>(frame.bitrateKbps) * 1000;
    }
  } else if (frame.bitrateKbps > 0 && frame.sampleRate > 0 && audioBytes > 0) {
    // CBR (or VBR without a header): frame bitrate against the audio bytes.
    out->audio.bitrate = static_cast<int64_t>(frame.bitrateKbps) * 1000;
    out->audio.duration =
        static_cast<double>(audioBytes) * 8.0 / static_cast<double>(out->audio.bitrate);
  }
  if (!(out->audio.duration > 0.0) || !std::isfinite(out->audio.duration)) {
    out->audio.duration = 0.0;
  }
  return true;
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
