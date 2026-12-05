// FreePlayer core — metadata: text decoding, filename/sidecar helpers and the
// per-container dispatch behind fp::meta::extract().
//
// Ported from shell/Sources/Core/Metadata.swift. The format-specific parsers
// live in the sibling .cpp files; this file owns everything that is not tied to
// one container layout.
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <limits>
#include <system_error>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {
namespace {

// Appends one Unicode scalar as UTF-8. Used by every decoder below.
void appendUtf8(std::string* out, uint32_t cp) {
  if (cp <= 0x7f) {
    out->push_back(static_cast<char>(cp));
  } else if (cp <= 0x7ff) {
    out->push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out->push_back(static_cast<char>(0x80 | (cp & 0x3f)));
  } else if (cp <= 0xffff) {
    out->push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
    out->push_back(static_cast<char>(0x80 | (cp & 0x3f)));
  } else {
    out->push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out->push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3f)));
    out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
    out->push_back(static_cast<char>(0x80 | (cp & 0x3f)));
  }
}

// Decodes one UTF-8 scalar starting at `p`. Returns the bytes consumed (>= 1)
// and stores U+FFFD for invalid sequences, so a crafted tag can never read out
// of bounds or throw.
size_t decodeOne(const uint8_t* p, size_t avail, uint32_t* cp) {
  if (avail == 0) {
    *cp = 0xFFFD;
    return 0;
  }
  const uint8_t b0 = p[0];
  if (b0 < 0x80) {
    *cp = b0;
    return 1;
  }
  auto cont = [&](size_t i) { return i < avail && (p[i] & 0xC0) == 0x80; };
  if (b0 >= 0xC2 && b0 <= 0xDF) {
    if (cont(1)) {
      *cp = ((static_cast<uint32_t>(b0 & 0x1f) << 6) | (p[1] & 0x3f));
      return 2;
    }
  } else if (b0 >= 0xE0 && b0 <= 0xEF) {
    if (cont(1) && cont(2)) {
      const uint32_t v = (static_cast<uint32_t>(b0 & 0x0f) << 12) |
                         (static_cast<uint32_t>(p[1] & 0x3f) << 6) | (p[2] & 0x3f);
      const bool overlong = (b0 == 0xE0 && p[1] < 0xA0);
      const bool surrogate = (b0 == 0xED && p[1] >= 0xA0);
      if (!overlong && !surrogate) {
        *cp = v;
        return 3;
      }
    }
  } else if (b0 >= 0xF0 && b0 <= 0xF4) {
    if (cont(1) && cont(2) && cont(3)) {
      const uint32_t v = (static_cast<uint32_t>(b0 & 0x07) << 18) |
                         (static_cast<uint32_t>(p[1] & 0x3f) << 12) |
                         (static_cast<uint32_t>(p[2] & 0x3f) << 6) | (p[3] & 0x3f);
      const bool overlong = (b0 == 0xF0 && p[1] < 0x90);
      const bool tooLarge = (b0 == 0xF4 && p[1] > 0x8F);
      if (!overlong && !tooLarge) {
        *cp = v;
        return 4;
      }
    }
  }
  *cp = 0xFFFD;
  return 1;
}

// CharacterSet.whitespacesAndNewlines (Metadata.swift trims with this set).
bool isUnicodeWhitespace(uint32_t cp) {
  if ((cp >= 0x09 && cp <= 0x0D) || cp == 0x20 || cp == 0x85 || cp == 0xA0) return true;
  if (cp == 0x1680) return true;
  if (cp >= 0x2000 && cp <= 0x200A) return true;
  if (cp == 0x2028 || cp == 0x2029 || cp == 0x202F || cp == 0x205F || cp == 0x3000) return true;
  return false;
}

// NSString lastPathComponent: split on both separators so Windows paths behave
// when the core builds there.
std::string fileNameOf(const std::string& path) {
  const size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

// NSString deletingPathExtension: strip from the last '.' unless the component
// is "."/".."/hidden-without-extension ("Song.mp3" -> "Song", ".mp3" -> ".mp3").
std::string stemOf(const std::string& name) {
  const size_t dot = name.find_last_of('.');
  if (dot == std::string::npos || dot == 0) return name;
  return name.substr(0, dot);
}

std::string extensionLowerOf(const std::string& path) {
  const std::string name = fileNameOf(path);
  const size_t dot = name.find_last_of('.');
  if (dot == std::string::npos || dot == 0 || dot + 1 >= name.size()) return "";
  return asciiLower(name.substr(dot + 1));
}

// Sidecar prefix rule (Metadata.swift:64): a stem ending in ".<digits>" is the
// host's own auto-fetched "<stem>.<trackId>.lrc" and must never prefix-match.
bool hasNumericSuffixStem(const std::string& stem) {
  size_t i = stem.size();
  size_t digits = 0;
  while (i > 0 && isAsciiDigit(static_cast<uint8_t>(stem[i - 1]))) {
    --i;
    ++digits;
  }
  return digits > 0 && i > 0 && stem[i - 1] == '.';
}

bool startsWith(const std::string& s, const std::string& prefix) {
  return s.size() >= prefix.size() && s.compare(0, prefix.size(), prefix) == 0;
}

std::string tagValue(const TagMap& tags, const char* key) {
  const auto it = tags.find(key);
  return it == tags.end() ? std::string() : it->second;
}

// Containers spell the same field differently: ID3 TYER/MP4 ©day/FLAC "date"
// all mean year; FLAC/Ogg write TRACKNUMBER where ID3 writes TRCK. Prefer the
// canonical key, fall back to the alternate.
std::string tagValueAlt(const TagMap& tags, const char* key, const char* alternate) {
  const std::string primary = tagValue(tags, key);
  if (!primary.empty()) return primary;
  return tagValue(tags, alternate);
}

// Metadata.swift:638-640 — a year is the first four digits of the date tag;
// anything shorter is not a year (the DB column can stay NULL).
int parseYearTag(const std::string& raw) {
  const std::string s = trimWhitespace(raw);
  if (s.size() < 4) return -1;
  int value = 0;
  for (size_t i = 0; i < 4; ++i) {
    if (!isAsciiDigit(static_cast<uint8_t>(s[i]))) return -1;
    value = value * 10 + (s[i] - '0');
  }
  return value;
}

// "3", "3/12", "03/12" -> 3; 0/absent -> -1 (DB NULL). Swift's Int(v) rejected
// "3/12" (Metadata.swift:601); accepting the leading number is deliberate so
// the common "track/total" form is not lost.
int parseTrackNumberTag(const std::string& raw) {
  const int value = parseLeadingInt(raw, 0);
  return value > 0 ? value : -1;
}

int64_t averageBitrate(int64_t fileSize, double duration) {
  if (fileSize <= 0 || !(duration > 0.0) || !std::isfinite(duration)) return 0;
  const double bps = static_cast<double>(fileSize) * 8.0 / duration;
  if (!std::isfinite(bps) || bps <= 0.0) return 0;
  if (bps >= static_cast<double>(std::numeric_limits<int64_t>::max())) {
    return std::numeric_limits<int64_t>::max();
  }
  return static_cast<int64_t>(std::llround(bps));
}

// ── Per-container glue ──────────────────────────────────────────────────────
// Each helper fills the accumulator from one file and returns false only for
// I/O or unusable-container failures, mirroring the Swift nil return
// (Metadata.swift:549-570, asset could not be loaded).

struct Accum {
  TagMap tags;
  AudioInfo audio;
  std::string lyrics;
  Artwork artwork;
  bool hasArtwork = false;
};

bool readMp3(FileSource& src, Accum* out, std::string* error) {
  const int64_t fileSize = src.size();
  size_t audioStart = 0;
  Id3Info id3;
  if (fileSize > 0) {
    const size_t headLen = static_cast<size_t>(std::min<int64_t>(fileSize, 10));
    std::string head;
    if (src.read(0, headLen, &head) && head.size() >= 3 && looksLikeId3(
            reinterpret_cast<const uint8_t*>(head.data()), head.size())) {
      const size_t tagBytes = id3TagBytesInFile(
          reinterpret_cast<const uint8_t*>(head.data()), head.size(), fileSize);
      if (tagBytes > 0) {
        audioStart = std::min<size_t>(tagBytes, static_cast<size_t>(fileSize));
        // A huge declared tag is skipped, not allocated (kMaxId3TagBytes).
        if (tagBytes <= kMaxId3TagBytes) {
          std::string tag;
          if (src.read(0, tagBytes, &tag)) {
            parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &id3);
            out->tags = id3.tags;
            out->lyrics = id3.lyrics;
            out->artwork = id3.artwork;
            out->hasArtwork = id3.hasArtwork;
          }
        }
      }
    }
  }

  // ID3v1 trailer: excluded from the audio byte count so the CBR duration is
  // not inflated by the 128-byte tag the way a whole-file division would be.
  int64_t id3v1Bytes = 0;
  if (fileSize >= 128) {
    std::string tail;
    if (src.read(fileSize - 128, 128, &tail) && tail.size() == 128 &&
        tail.compare(0, 3, "TAG") == 0) {
      id3v1Bytes = 128;
    }
  }
  int64_t audioBytes = fileSize - static_cast<int64_t>(audioStart) - id3v1Bytes;
  if (audioBytes < 0) audioBytes = 0;

  const size_t probeLen =
      static_cast<size_t>(std::min<int64_t>(audioBytes, static_cast<int64_t>(kMaxMp3ProbeBytes)));
  std::string probe;
  if (probeLen > 0 && !src.read(static_cast<int64_t>(audioStart), probeLen, &probe)) {
    probe.clear();
  }
  Mp3Info info;
  const bool parsed = parseMp3Audio(reinterpret_cast<const uint8_t*>(probe.data()), probe.size(),
                                    audioBytes, &info);
  if (!parsed || !info.hasFrame) {
    if (error) *error = "no MPEG audio frames found";
    return false;
  }
  out->audio = info.audio;
  return true;
}

bool readFlac(FileSource& src, Accum* out, std::string* error) {
  FlacInfo info;
  if (!parseFlac(src, &info)) {
    if (error) *error = "not a FLAC stream";
    return false;
  }
  out->tags = info.tags;
  out->audio = info.audio;
  out->artwork = info.artwork;
  out->hasArtwork = info.hasArtwork;
  return true;
}

bool readOgg(FileSource& src, Accum* out, std::string* error) {
  OggInfo info;
  if (!parseOgg(src, &info)) {
    if (error) *error = "not a readable Ogg Vorbis/Opus stream";
    return false;
  }
  out->tags = info.tags;
  out->audio = info.audio;
  return true;
}

bool readMp4(FileSource& src, Accum* out, std::string* error) {
  Mp4Info info;
  if (!parseMp4(src, &info)) {
    if (error) *error = "no MP4 moov atom";
    return false;
  }
  out->tags = info.tags;
  out->audio = info.audio;
  out->lyrics = info.lyrics;
  out->artwork = info.artwork;
  out->hasArtwork = info.hasArtwork;
  return true;
}

bool readAac(FileSource& src, Accum* out, std::string* error) {
  const int64_t fileSize = src.size();
  std::string head;
  const size_t headLen = static_cast<size_t>(std::min<int64_t>(fileSize, 12));
  if (headLen > 0) src.read(0, headLen, &head);
  if (head.size() >= 8 &&
      looksLikeIsoBmff(reinterpret_cast<const uint8_t*>(head.data()), head.size())) {
    if (readMp4(src, out, error)) return true;
    // Fall through: some encoders prepend ftyp-like bytes to raw ADTS.
  }
  AdtsInfo info;
  if (!parseAdts(src, &info)) {
    if (error) *error = "no AAC frames found";
    return false;
  }
  out->audio = info.audio;
  return true;
}

bool readWav(FileSource& src, Accum* out, std::string* error) {
  PcmInfo info;
  if (!parseWav(src, &info)) {
    if (error) *error = "not a RIFF/WAVE file";
    return false;
  }
  out->tags = info.tags;
  out->audio = info.audio;
  out->lyrics = info.lyrics;
  out->artwork = info.artwork;
  out->hasArtwork = info.hasArtwork;
  return true;
}

bool readAiff(FileSource& src, Accum* out, std::string* error) {
  PcmInfo info;
  if (!parseAiff(src, &info)) {
    if (error) *error = "not an AIFF/AIFC file";
    return false;
  }
  out->tags = info.tags;
  out->audio = info.audio;
  out->lyrics = info.lyrics;
  out->artwork = info.artwork;
  out->hasArtwork = info.hasArtwork;
  return true;
}

}  // namespace

// ── Text ────────────────────────────────────────────────────────────────────
std::string latin1ToUtf8(const uint8_t* p, size_t len) {
  std::string out;
  out.reserve(len);
  for (size_t i = 0; i < len; ++i) {
    appendUtf8(&out, p[i]);
  }
  return out;
}

std::string sanitizeUtf8(const uint8_t* p, size_t len) {
  std::string out;
  out.reserve(len);
  size_t i = 0;
  while (i < len) {
    uint32_t cp = 0;
    size_t used = decodeOne(p + i, len - i, &cp);
    if (used == 0) break;
    if (cp == 0xFFFD && used == 1 && !(p[i] == 0xEF)) {
      // Preserve one replacement character per invalid byte.
      out += "\xEF\xBF\xBD";
    } else {
      appendUtf8(&out, cp);
    }
    i += used;
  }
  return out;
}

std::string utf16ToUtf8(const uint8_t* p, size_t len, bool bigEndian) {
  std::string out;
  out.reserve(len);
  size_t i = 0;
  auto unitAt = [&](size_t k) -> uint32_t {
    return bigEndian ? ((static_cast<uint32_t>(p[k]) << 8) | p[k + 1])
                     : ((static_cast<uint32_t>(p[k + 1]) << 8) | p[k]);
  };
  while (i + 1 < len) {
    uint32_t u = unitAt(i);
    i += 2;
    if (u >= 0xD800 && u <= 0xDBFF) {
      if (i + 1 < len) {
        const uint32_t lo = unitAt(i);
        if (lo >= 0xDC00 && lo <= 0xDFFF) {
          i += 2;
          u = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00);
        } else {
          u = 0xFFFD;
        }
      } else {
        u = 0xFFFD;
      }
    } else if (u >= 0xDC00 && u <= 0xDFFF) {
      u = 0xFFFD;
    }
    appendUtf8(&out, u);
  }
  // A trailing odd byte is a truncated code unit: ignore it rather than emit
  // a replacement (Swift's decoder also refuses the whole buffer).
  return out;
}

std::string trimWhitespace(const std::string& s) {
  size_t start = 0;
  while (start < s.size()) {
    uint32_t cp = 0;
    const size_t used = decodeOne(reinterpret_cast<const uint8_t*>(s.data()) + start,
                                  s.size() - start, &cp);
    if (used == 0 || !isUnicodeWhitespace(cp)) break;
    start += used;
  }
  size_t end = s.size();
  while (end > start) {
    size_t p = end - 1;
    while (p > start && (static_cast<uint8_t>(s[p]) & 0xC0) == 0x80) --p;
    uint32_t cp = 0;
    const size_t used = decodeOne(reinterpret_cast<const uint8_t*>(s.data()) + p, end - p, &cp);
    if (used == 0 || !isUnicodeWhitespace(cp)) break;
    end = p;
  }
  return s.substr(start, end - start);
}

bool isBlank(const std::string& s) { return trimWhitespace(s).empty(); }

std::string asciiLower(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

size_t utf8CodePointCount(const std::string& s) {
  size_t count = 0;
  size_t i = 0;
  while (i < s.size()) {
    uint32_t cp = 0;
    const size_t used =
        decodeOne(reinterpret_cast<const uint8_t*>(s.data()) + i, s.size() - i, &cp);
    if (used == 0) break;
    i += used;
    ++count;
  }
  return count;
}

int parseLeadingInt(const std::string& s, int fallback) {
  size_t i = 0;
  while (i < s.size() && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) ++i;
  bool negative = false;
  if (i < s.size() && (s[i] == '+' || s[i] == '-')) {
    negative = s[i] == '-';
    ++i;
  }
  long long value = 0;
  bool any = false;
  while (i < s.size() && isAsciiDigit(static_cast<uint8_t>(s[i]))) {
    if (value <= 100000000000LL) value = value * 10 + (s[i] - '0');
    ++i;
    any = true;
  }
  if (!any) return fallback;
  if (negative) value = -value;
  if (value > std::numeric_limits<int>::max()) return std::numeric_limits<int>::max();
  if (value < std::numeric_limits<int>::min()) return std::numeric_limits<int>::min();
  return static_cast<int>(value);
}

bool parseReplayGainValue(const std::string& raw, double* out) {
  if (!out) return false;
  // Some taggers write U+2212 MINUS SIGN instead of ASCII '-'.
  std::string cleaned;
  cleaned.reserve(raw.size());
  for (size_t i = 0; i < raw.size();) {
    if (i + 2 < raw.size() && static_cast<uint8_t>(raw[i]) == 0xE2 &&
        static_cast<uint8_t>(raw[i + 1]) == 0x88 && static_cast<uint8_t>(raw[i + 2]) == 0x92) {
      cleaned.push_back('-');
      i += 3;
    } else {
      cleaned.push_back(raw[i]);
      ++i;
    }
  }
  cleaned = trimWhitespace(cleaned);
  std::string number;
  for (char ch : cleaned) {
    if ((ch >= '0' && ch <= '9') || ch == '-' || ch == '+' || ch == '.') {
      number.push_back(ch);
    } else if (ch == ',' && number.find('.') == std::string::npos) {
      number.push_back('.');  // comma decimal separator
    } else {
      break;  // stops before the "dB" unit, like Metadata.swift:423-439
    }
  }
  if (number.empty()) return false;
  char* end = nullptr;
  const double value = std::strtod(number.c_str(), &end);
  if (end != number.c_str() + number.size()) return false;
  if (!std::isfinite(value)) return false;
  *out = value;
  return true;
}

std::string sniffImageMime(const std::string& bytes) {
  const auto* p = reinterpret_cast<const uint8_t*>(bytes.data());
  const size_t n = bytes.size();
  if (n >= 3 && p[0] == 0xFF && p[1] == 0xD8 && p[2] == 0xFF) return "image/jpeg";
  if (n >= 8 && p[0] == 0x89 && p[1] == 0x50 && p[2] == 0x4E && p[3] == 0x47) return "image/png";
  if (n >= 6 && std::memcmp(p, "GIF87a", 6) == 0) return "image/gif";
  if (n >= 6 && std::memcmp(p, "GIF89a", 6) == 0) return "image/gif";
  if (n >= 2 && p[0] == 'B' && p[1] == 'M') return "image/bmp";
  if (n >= 12 && std::memcmp(p, "RIFF", 4) == 0 && std::memcmp(p + 8, "WEBP", 4) == 0) {
    return "image/webp";
  }
  return "";
}

bool isAsciiLetter(uint8_t c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}
bool isAsciiDigit(uint8_t c) { return c >= '0' && c <= '9'; }

bool looksLikeId3(const uint8_t* p, size_t n) {
  return p && n >= 3 && p[0] == 'I' && p[1] == 'D' && p[2] == '3';
}

bool readSource(const ByteSource& src, int64_t offset, size_t len, std::string* out) {
  return src.read(offset, len, out);
}

}  // namespace detail

// ── Public API ──────────────────────────────────────────────────────────────
std::string cleanAudioStem(const std::string& stem) {
  // Metadata.swift:34-44 — NSRegularExpression "_[A-Za-z]{1,4}$": an underscore
  // followed by 1..4 ASCII letters at the very end. The regex engine picks the
  // leftmost match, i.e. the longest qualifying run, so try 4 letters first.
  for (size_t letters = 4; letters >= 1; --letters) {
    if (stem.size() < letters + 1) continue;
    const size_t underscore = stem.size() - letters - 1;
    if (stem[underscore] != '_') continue;
    bool allLetters = true;
    for (size_t i = underscore + 1; i < stem.size(); ++i) {
      if (!detail::isAsciiLetter(static_cast<uint8_t>(stem[i]))) {
        allLetters = false;
        break;
      }
    }
    if (allLetters) return stem.substr(0, underscore);
  }
  return stem;
}

std::string findSidecarLrc(const std::string& audioPath) {
  // Metadata.swift:46-73.
  namespace fs = std::filesystem;
  const fs::path audio(audioPath);
  const std::string audioName = audio.filename().string();
  const std::string audioStem = cleanAudioStem(detail::stemOf(audioName));
  const fs::path dir = audio.parent_path();
  if (dir.empty()) return "";

  std::error_code ec;
  fs::directory_iterator it(dir, ec);
  if (ec) return "";
  const fs::directory_iterator end;

  struct Candidate {
    std::string full;
    std::string stem;
  };
  std::vector<Candidate> candidates;
  // Non-throwing increment: a permission error part-way through a directory
  // listing must not propagate an exception out of the import loop.
  for (; !ec && it != end; it.increment(ec)) {
    const std::string name = it->path().filename().string();
    if (detail::extensionLowerOf(name) != "lrc") continue;
    const std::string stem = cleanAudioStem(detail::stemOf(name));
    const std::string full = (dir / name).string();
    if (stem == audioStem) return full;  // exact match wins (Swift:56)
    candidates.push_back(Candidate{full, stem});
  }

  // Swift enumerates the directory in filesystem order; sorting makes the
  // prefix choice deterministic instead of dependent on readdir order.
  std::sort(candidates.begin(), candidates.end(),
            [](const Candidate& a, const Candidate& b) { return a.full < b.full; });

  const std::string a = detail::asciiLower(audioStem);
  for (const auto& candidate : candidates) {
    if (detail::hasNumericSuffixStem(candidate.stem)) continue;
    const std::string s = detail::asciiLower(candidate.stem);
    const size_t minLen = std::min(detail::utf8CodePointCount(a), detail::utf8CodePointCount(s));
    if (minLen >= 8 && detail::startsWith(s, a)) return candidate.full;
  }
  return "";
}

bool isAudioExtension(const std::string& ext) {
  // Private copy of Paths.audioExtensions (Paths.swift:15-18). Kept in sync
  // manually because another module owns Paths during the port.
  static const char* const kAudioExtensions[] = {
      "mp3", "flac", "m4a", "mp4", "aac", "wav", "aif",
      "aiff", "m4b", "ogg", "oga", "opus",
  };
  std::string lowered = detail::asciiLower(ext);
  if (!lowered.empty() && lowered.front() == '.') lowered.erase(lowered.begin());
  for (const char* known : kAudioExtensions) {
    if (lowered == known) return true;
  }
  return false;
}

bool isAudioFile(const std::string& path) {
  // Same rule as Paths.isAudioFile: non-empty extension in the whitelist.
  return isAudioExtension(detail::extensionLowerOf(path));
}

bool extract(const std::string& path, TrackMeta* out, std::string* error) {
  if (!out) {
    if (error) *error = "null output";
    return false;
  }
  *out = TrackMeta{};
  out->fileName = detail::fileNameOf(path);
  out->fileFormat = detail::extensionLowerOf(path);
  if (!isAudioExtension(out->fileFormat)) {
    if (error) *error = "unsupported audio format: " + out->fileFormat;
    return false;
  }

  detail::FileSource src;
  if (!src.open(path, error)) return false;
  const int64_t fileSize = src.size();
  out->fileSize = fileSize > 0 ? fileSize : 0;

  detail::Accum accum;
  std::string perr;
  bool ok = false;
  if (out->fileFormat == "mp3") {
    ok = detail::readMp3(src, &accum, &perr);
  } else if (out->fileFormat == "flac") {
    ok = detail::readFlac(src, &accum, &perr);
  } else if (out->fileFormat == "ogg" || out->fileFormat == "oga" ||
             out->fileFormat == "opus") {
    ok = detail::readOgg(src, &accum, &perr);
  } else if (out->fileFormat == "m4a" || out->fileFormat == "mp4" ||
             out->fileFormat == "m4b") {
    ok = detail::readMp4(src, &accum, &perr);
  } else if (out->fileFormat == "aac") {
    ok = detail::readAac(src, &accum, &perr);
  } else if (out->fileFormat == "wav") {
    ok = detail::readWav(src, &accum, &perr);
  } else if (out->fileFormat == "aif" || out->fileFormat == "aiff") {
    ok = detail::readAiff(src, &accum, &perr);
  } else {
    perr = "unsupported audio format: " + out->fileFormat;
  }
  if (!ok) {
    if (error) *error = perr.empty() ? "unreadable audio file" : perr;
    return false;
  }

  const detail::TagMap& tags = accum.tags;
  out->title = detail::trimWhitespace(detail::tagValue(tags, "title"));
  if (out->title.empty()) {
    // Metadata.swift:633-636 — filename-derived fallback title.
    out->title = cleanAudioStem(detail::stemOf(out->fileName));
  }
  out->artist = detail::trimWhitespace(detail::tagValue(tags, "artist"));
  out->album = detail::trimWhitespace(detail::tagValue(tags, "album"));
  out->genre = detail::trimWhitespace(detail::tagValue(tags, "genre"));
  out->year = detail::parseYearTag(detail::tagValueAlt(tags, "year", "date"));
  out->trackNumber =
      detail::parseTrackNumberTag(detail::tagValueAlt(tags, "track", "tracknumber"));
  out->discNumber =
      detail::parseTrackNumberTag(detail::tagValueAlt(tags, "disc", "discnumber"));

  double duration = accum.audio.duration;
  if (!std::isfinite(duration) || duration < 0.0) duration = 0.0;
  out->duration = duration;
  out->sampleRate = accum.audio.sampleRate > 0 ? accum.audio.sampleRate : 0;
  out->channels = accum.audio.channels > 0 ? accum.audio.channels : 0;
  if (out->sampleRate == 0 && accum.audio.totalSamples > 0 && duration > 0.0) {
    // Container stated a sample count but no rate: derive the rate.
    const double rate = static_cast<double>(accum.audio.totalSamples) / duration;
    if (std::isfinite(rate) && rate > 0.0 && rate < 2.0e9) {
      out->sampleRate = static_cast<int>(rate + 0.5);
    }
  }

  // Bitrate: prefer what the container states about the audio payload (MP3
  // frame/Xing, WAV byte rate, ADTS frame size); otherwise the average derived
  // from file size and duration, exactly like Metadata.swift:669-672 (but in
  // bps instead of the Swift/Tracks column's kbps).
  if (accum.audio.bitrate > 0) {
    out->bitrate = accum.audio.bitrate;
  } else {
    out->bitrate = detail::averageBitrate(out->fileSize, duration);
  }

  // Embedded lyrics: ID3 USLT/SYLT and MP4 ©lyr arrive through the container
  // glue; FLAC/Ogg carry them as Vorbis comments (Metadata.swift:474-498).
  out->lyrics = detail::trimWhitespace(accum.lyrics);
  if (out->lyrics.empty()) out->lyrics = detail::trimWhitespace(detail::lyricsFromTags(tags));
  if (!out->lyrics.empty()) {
    out->lyricsSource = "file";
  } else {
    out->lyrics.clear();
  }
  if (accum.hasArtwork && !accum.artwork.bytes.empty()) {
    out->artwork.bytes = accum.artwork.bytes;
    out->artwork.mime = accum.artwork.mime.empty()
                            ? detail::sniffImageMime(accum.artwork.bytes)
                            : accum.artwork.mime;
    out->coverSource = "file";
  }

  // ReplayGain: same range guards as Metadata.swift:445-453, so a corrupt tag
  // can never become an absurd playback gain. Absent tags keep the DB defaults.
  double gain = 0.0;
  double peak = 0.0;
  bool hasGain = false;
  bool hasPeak = false;
  if (detail::parseReplayGainValue(detail::tagValue(tags, "replaygain_track_gain"), &gain) &&
      std::fabs(gain) <= 60.0) {
    hasGain = true;
  }
  if (detail::parseReplayGainValue(detail::tagValue(tags, "replaygain_track_peak"), &peak) &&
      peak > 0.0 && peak <= 10.0) {
    hasPeak = true;
  }
  if (hasGain || hasPeak) {
    out->hasReplayGain = true;
    out->replayGainGain = hasGain ? gain : 0.0;
    out->replayGainPeak = hasPeak ? peak : 0.0;
  }

  // Metadata.swift:610-614: the file's own tags decide provenance. An empty
  // tag map is the filename fallback even when the container parsed fine.
  out->metaSource = tags.empty() ? "filename" : "file";
  return true;
}

}  // namespace meta
}  // namespace fp
