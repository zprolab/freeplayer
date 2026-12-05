// FreePlayer core — MP4 / M4A (ISO BMFF) atoms.
//
// Replaces what AVFoundation supplied for .m4a/.mp4: duration (mvhd), sample
// rate and channels (stsd sound sample entry) and the iTunes metadata atoms
// (ilst: ©nam/©ART/©alb/©gen/©day/trkn/disk/covr/©lyr). Metadata.swift used
// AVFoundation for all of this (Metadata.swift:565-724); the atom layouts below
// are from the ISO/IEC 14496-12 / QuickTime file format.
//
// moov is often written at the END of the file (iTunes, ffmpeg), so the
// file-level walker locates it by scanning top-level boxes and reads only that
// box, never the whole file.
#include <algorithm>
#include <cstdlib>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

// '©nam' etc. carry the Latin-1 copyright byte 0xA9, not a UTF-8 sequence.
constexpr uint32_t kNam = 0xA96E616Du;  // ©nam
constexpr uint32_t kArt = 0xA9415254u;  // ©ART
constexpr uint32_t kAlb = 0xA9616C62u;  // ©alb
constexpr uint32_t kGen = 0xA967656Eu;  // ©gen
constexpr uint32_t kDay = 0xA9646179u;  // ©day
constexpr uint32_t kLyr = 0xA96C7972u;  // ©lyr

bool isAudioSampleFormat(uint32_t format) {
  static const uint32_t kAudioFormats[] = {
      fourcc("mp4a"), fourcc("alac"), fourcc("ac-3"), fourcc("ec-3"),
      fourcc("fLaC"), fourcc("Opus"), fourcc("lpcm"), fourcc("sowt"),
      fourcc("twos"), fourcc("samr"), fourcc("sawb"), fourcc("mp4s"),
  };
  for (const uint32_t known : kAudioFormats) {
    if (format == known) return true;
  }
  return false;
}

bool isContainerAtom(uint32_t type) {
  return type == fourcc("moov") || type == fourcc("trak") || type == fourcc("mdia") ||
         type == fourcc("minf") || type == fourcc("stbl") || type == fourcc("udta") ||
         type == fourcc("edts");
}

struct MoovState {
  Mp4Info* info = nullptr;
  uint32_t mvhdTimescale = 0;
  uint64_t mvhdDuration = 0;
  uint32_t mdhdTimescale = 0;
  uint64_t mdhdDuration = 0;
  int depthBudget = 0;
};

void walkAtoms(Reader reader, MoovState* state, int depth);

void parseMvhd(const AtomRef& atom, MoovState* state) {
  // mvhd (FullBox): version/flags(4), creation, modification, timescale,
  // duration. v1 uses 64-bit creation/modification/duration.
  Reader r(atom.body, atom.bodySize);
  uint8_t version = 0;
  if (!r.u8(&version) || !r.skip(3)) return;
  if (version == 1) {
    if (!r.skip(16)) return;  // creation(8) + modification(8)
    uint32_t timescale = 0;
    uint64_t duration = 0;
    if (!r.u32be(&timescale) || !r.u64be(&duration)) return;
    state->mvhdTimescale = timescale;
    state->mvhdDuration = duration;
  } else {
    if (!r.skip(8)) return;  // creation(4) + modification(4)
    uint32_t timescale = 0;
    uint32_t duration = 0;
    if (!r.u32be(&timescale) || !r.u32be(&duration)) return;
    state->mvhdTimescale = timescale;
    state->mvhdDuration = duration;
  }
}

void parseMdhd(const AtomRef& atom, MoovState* state) {
  // mdhd has the same shape as mvhd; used only when mvhd is missing.
  Reader r(atom.body, atom.bodySize);
  uint8_t version = 0;
  if (!r.u8(&version) || !r.skip(3)) return;
  if (version == 1) {
    if (!r.skip(16)) return;
    uint32_t timescale = 0;
    uint64_t duration = 0;
    if (!r.u32be(&timescale) || !r.u64be(&duration)) return;
    state->mdhdTimescale = timescale;
    state->mdhdDuration = duration;
  } else {
    if (!r.skip(8)) return;
    uint32_t timescale = 0;
    uint32_t duration = 0;
    if (!r.u32be(&timescale) || !r.u32be(&duration)) return;
    state->mdhdTimescale = timescale;
    state->mdhdDuration = duration;
  }
}

void parseStsd(const AtomRef& atom, MoovState* state) {
  // stsd (FullBox): version/flags, entry_count, then sample entries. An audio
  // sample entry (mp4a/alac/...) is 28 bytes before any child boxes:
  //   reserved(6) data_ref_index(2) version(2) revision(2) vendor(4)
  //   channelcount(2) samplesize(2) compression_id(2) packet_size(2)
  //   samplerate(4, 16.16 fixed point)
  Reader r(atom.body, atom.bodySize);
  uint8_t version = 0;
  if (!r.u8(&version) || !r.skip(3)) return;
  uint32_t entryCount = 0;
  if (!r.u32be(&entryCount)) return;
  for (uint32_t i = 0; i < entryCount && r.remaining() >= 8; ++i) {
    AtomRef entry;
    if (!nextAtom(&r, &entry)) return;
    if (entry.bodySize < 28) continue;
    // A .mp4 may carry a video track first: its "sample entry" would decode as
    // nonsense (video width at the channel-count offset), so only accept the
    // formats that are actually audio sample descriptions.
    if (!isAudioSampleFormat(entry.type)) continue;
    const uint16_t channels = getBe16(entry.body + 16);
    const uint16_t sampleSize = getBe16(entry.body + 18);
    const uint32_t rateFixed = getBe32(entry.body + 24);
    if (state->info->audio.channels == 0 && channels > 0 && channels <= 64) {
      state->info->audio.channels = channels;
    }
    if (state->info->audio.bitsPerSample == 0 && sampleSize > 0 && sampleSize <= 64) {
      state->info->audio.bitsPerSample = sampleSize;
    }
    const uint32_t rate = rateFixed >> 16;
    if (state->info->audio.sampleRate == 0 && rate > 0) {
      state->info->audio.sampleRate = static_cast<int>(rate);
    }
    if (state->info->audio.sampleRate != 0 && state->info->audio.channels != 0) return;
  }
}

std::string dataText(const uint8_t* payload, size_t len, uint32_t dataType) {
  if (len == 0) return "";
  if (dataType == 2) {
    // UTF-16BE text (some taggers).
    size_t n = len;
    while (n >= 2 && payload[n - 1] == 0 && payload[n - 2] == 0) n -= 2;
    return trimWhitespace(utf16ToUtf8(payload, n, true));
  }
  size_t n = len;
  while (n > 0 && payload[n - 1] == 0) --n;
  return trimWhitespace(sanitizeUtf8(payload, n));
}

void parseIlstData(uint32_t itemType, const uint8_t* p, size_t n, Mp4Info* out) {
  // "data" atom body: 1 byte version + 3 byte type flags, 4 byte locale, payload.
  if (n < 8 || !out) return;
  const uint32_t dataType = getBe32(p) & 0xFFFFFFu;
  const uint8_t* payload = p + 8;
  const size_t len = n - 8;
  switch (itemType) {
    case kNam:
      out->tags["title"] = dataText(payload, len, dataType);
      break;
    case kArt:
      out->tags["artist"] = dataText(payload, len, dataType);
      break;
    case kAlb:
      out->tags["album"] = dataText(payload, len, dataType);
      break;
    case kGen:
      out->tags["genre"] = dataText(payload, len, dataType);
      break;
    case kDay:
      out->tags["year"] = dataText(payload, len, dataType);
      break;
    case kLyr:
      out->lyrics = dataText(payload, len, dataType);
      break;
    case 0x74726B6Eu: {  // trkn: 2 reserved, 2 track, 2 total, 2 reserved
      if (len >= 4) {
        const uint16_t track = getBe16(payload + 2);
        if (track > 0) out->tags["track"] = std::to_string(track);
      }
      break;
    }
    case 0x6469736Bu: {  // disk: 2 reserved, 2 disc, 2 total
      if (len >= 4) {
        const uint16_t disc = getBe16(payload + 2);
        if (disc > 0) out->tags["disc"] = std::to_string(disc);
      }
      break;
    }
    case 0x636F7672u: {  // covr: encoded image bytes; type 13=jpeg, 14=png
      if (len == 0 || len > kMaxArtworkBytes) return;
      out->artwork.bytes.assign(reinterpret_cast<const char*>(payload), len);
      if (dataType == 13) {
        out->artwork.mime = "image/jpeg";
      } else if (dataType == 14) {
        out->artwork.mime = "image/png";
      } else {
        out->artwork.mime = sniffImageMime(out->artwork.bytes);
      }
      out->hasArtwork = true;
      break;
    }
    default:
      break;
  }
}

void parseFreeformItem(const AtomRef& item, Mp4Info* out) {
  // "----" freeform item: mean (reversed DNS), name, data. ReplayGain in M4A
  // lives at com.apple.iTunes:replaygain_track_gain/_peak.
  Reader r(item.body, item.bodySize);
  std::string name;
  while (r.remaining() >= 8) {
    AtomRef child;
    if (!nextAtom(&r, &child)) break;
    if (child.type == fourcc("name")) {
      if (child.bodySize > 4) {
        name = asciiLower(trimWhitespace(std::string(
            reinterpret_cast<const char*>(child.body + 4), child.bodySize - 4)));
      }
    } else if (child.type == fourcc("data") && !name.empty()) {
      if (child.bodySize < 8) continue;
      const uint32_t dataType = getBe32(child.body) & 0xFFFFFFu;
      const std::string value =
          dataText(child.body + 8, child.bodySize - 8, dataType);
      if (value.empty()) continue;
      if (name == "replaygain_track_gain" || name == "replaygain_track_peak") {
        out->tags[name] = value;
      }
    }
  }
}

void parseIlst(const AtomRef& atom, MoovState* state) {
  Mp4Info* out = state->info;
  Reader items(atom.body, atom.bodySize);
  size_t steps = 0;
  while (items.remaining() >= 8) {
    if (++steps > kMaxWalkSteps) return;
    AtomRef item;
    if (!nextAtom(&items, &item)) return;
    if (item.type == fourcc("----")) {
      parseFreeformItem(item, out);
      continue;
    }
    Reader children(item.body, item.bodySize);
    while (children.remaining() >= 8) {
      AtomRef child;
      if (!nextAtom(&children, &child)) break;
      if (child.type != fourcc("data")) continue;
      parseIlstData(item.type, child.body, child.bodySize, out);
      break;  // only the first "data" child is the value
    }
  }
}

void walkAtoms(Reader reader, MoovState* state, int depth) {
  if (depth > 12) return;
  size_t steps = 0;
  while (reader.remaining() >= 8) {
    if (++steps > kMaxWalkSteps) return;
    AtomRef atom;
    if (!nextAtom(&reader, &atom)) return;
    const uint32_t type = atom.type;
    if (type == fourcc("mvhd")) {
      parseMvhd(atom, state);
    } else if (type == fourcc("mdhd")) {
      parseMdhd(atom, state);
    } else if (type == fourcc("stsd")) {
      parseStsd(atom, state);
    } else if (type == fourcc("ilst")) {
      parseIlst(atom, state);
    } else if (type == fourcc("meta")) {
      // "meta" is a FullBox: 4 bytes version/flags precede the child atoms.
      Reader children(atom.body, atom.bodySize);
      if (!children.skip(4)) continue;
      walkAtoms(children, state, depth + 1);
    } else if (isContainerAtom(type)) {
      Reader children(atom.body, atom.bodySize);
      walkAtoms(children, state, depth + 1);
    }
  }
}

}  // namespace

bool nextAtom(Reader* r, AtomRef* out) {
  if (!r || !out) return false;
  if (r->remaining() < 8) return false;
  const size_t start = r->pos();
  uint32_t size32 = 0;
  uint32_t type = 0;
  if (!r->u32be(&size32) || !r->u32be(&type)) return false;
  uint64_t total = size32;
  if (size32 == 1) {
    if (!r->u64be(&total)) return false;  // 64-bit size
  } else if (size32 == 0) {
    total = static_cast<uint64_t>(r->remaining() + 8);  // to end of parent
  }
  const size_t headerSize = r->pos() - start;
  if (total < headerSize) return false;  // malformed (smaller than its own header)
  const uint64_t bodyLen = total - headerSize;
  if (bodyLen > r->remaining()) return false;  // truncated atom
  const uint8_t* body = nullptr;
  if (!r->bytes(static_cast<size_t>(bodyLen), &body)) return false;
  out->type = type;
  out->body = body;
  out->bodySize = static_cast<size_t>(bodyLen);
  return true;
}

bool looksLikeIsoBmff(const uint8_t* head, size_t headSize) {
  if (!head || headSize < 8) return false;
  const uint32_t size = getBe32(head);
  const uint32_t type = getBe32(head + 4);
  if (size != 0 && size != 1 && size < 8) return false;
  static const uint32_t kTopLevel[] = {
      fourcc("ftyp"), fourcc("styp"), fourcc("moov"), fourcc("mdat"), fourcc("free"),
      fourcc("skip"), fourcc("wide"), fourcc("moof"), fourcc("uuid"), fourcc("meta"),
  };
  for (const uint32_t known : kTopLevel) {
    if (type == known) return true;
  }
  return false;
}

bool parseMp4Moov(const uint8_t* data, size_t size, Mp4Info* out) {
  if (!data || size < 8 || !out) return false;
  *out = Mp4Info{};
  MoovState state;
  state.info = out;
  Reader reader(data, size);
  walkAtoms(reader, &state, 0);
  if (state.mvhdTimescale > 0) {
    out->audio.duration = static_cast<double>(state.mvhdDuration) / state.mvhdTimescale;
  } else if (state.mdhdTimescale > 0) {
    out->audio.duration = static_cast<double>(state.mdhdDuration) / state.mdhdTimescale;
  }
  if (!(out->audio.duration > 0.0)) out->audio.duration = 0.0;
  out->hasMoov = true;
  return true;
}

bool parseMp4(const ByteSource& src, Mp4Info* out) {
  if (!out) return false;
  *out = Mp4Info{};
  const int64_t fileSize = src.size();
  if (fileSize < 8) return false;

  // Top-level box scan: find "moov" without reading the (possibly huge) mdat.
  int64_t pos = 0;
  size_t steps = 0;
  int64_t moovOffset = -1;
  uint64_t moovSize = 0;
  while (pos + 8 <= fileSize) {
    if (++steps > kMaxWalkSteps) break;
    std::string header;
    if (!src.read(pos, 8, &header)) break;
    const auto* p = reinterpret_cast<const uint8_t*>(header.data());
    uint64_t size = getBe32(p);
    const uint32_t type = getBe32(p + 4);
    size_t headerSize = 8;
    if (size == 1) {
      std::string extended;
      if (!src.read(pos + 8, 8, &extended)) break;
      size = getBe64(reinterpret_cast<const uint8_t*>(extended.data()));
      headerSize = 16;
    } else if (size == 0) {
      size = static_cast<uint64_t>(fileSize - pos);  // box runs to EOF
    }
    if (size < headerSize) break;                          // malformed
    if (size > static_cast<uint64_t>(fileSize - pos)) break;  // truncated file
    if (type == fourcc("moov")) {
      moovOffset = pos + static_cast<int64_t>(headerSize);
      moovSize = size - headerSize;
      break;
    }
    pos += static_cast<int64_t>(size);
  }
  if (moovOffset < 0) return false;
  if (moovSize > kMaxContainerBoxBytes) return false;  // refuse an absurd moov
  std::string moov;
  if (!src.read(moovOffset, static_cast<size_t>(moovSize), &moov)) return false;
  return parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), out);
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
