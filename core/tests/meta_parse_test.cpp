// FreePlayer core — metadata parser tests on crafted bytes.
//
// These feed syntactically valid (and deliberately malformed) buffers straight
// into the private parsers (core/src/meta/meta_internal.hpp) so the container
// layouts are covered without committing binary fixtures.
#include <cmath>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#include "../src/meta/meta_internal.hpp"
#include "test_util.hpp"

namespace detail = fp::meta::detail;
using fp::meta::Artwork;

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
  Bytes out = be32(static_cast<uint32_t>(v >> 32));
  out += be32(static_cast<uint32_t>(v & 0xFFFFFFFFu));
  return out;
}
Bytes le64(uint64_t v) {
  Bytes out = le32(static_cast<uint32_t>(v & 0xFFFFFFFFu));
  out += le32(static_cast<uint32_t>(v >> 32));
  return out;
}
Bytes synchsafe(uint32_t v) {
  Bytes out(4, '\0');
  out[0] = static_cast<char>((v >> 21) & 0x7f);
  out[1] = static_cast<char>((v >> 14) & 0x7f);
  out[2] = static_cast<char>((v >> 7) & 0x7f);
  out[3] = static_cast<char>(v & 0x7f);
  return out;
}

// ── ID3v2 ──────────────────────────────────────────────────────────────────
Bytes id3Frame(const std::string& id, const Bytes& payload, int version) {
  Bytes out = id;
  out += version == 4 ? synchsafe(static_cast<uint32_t>(payload.size()))
                      : be32(static_cast<uint32_t>(payload.size()));
  out += Bytes(2, '\0');  // frame flags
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

Bytes id3Text(uint8_t enc, const std::string& text) { return Bytes(1, static_cast<char>(enc)) + text; }

Bytes id3Txxx(const std::string& desc, const std::string& value) {
  Bytes out(1, '\x03');
  out += desc;
  out.push_back('\0');
  out += value;
  return out;
}

Bytes id3Apic(int pictureType, const std::string& mime, const Bytes& image) {
  Bytes out(1, '\0');  // encoding: Latin-1
  out += mime;
  out.push_back('\0');
  out.push_back(static_cast<char>(pictureType));
  out.push_back('\0');  // empty description terminator
  out += image;
  return out;
}

// ── FLAC ───────────────────────────────────────────────────────────────────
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
  Bytes out = be16(4096) + be16(4096);   // min/max block size
  out += Bytes(3, '\0') + Bytes(3, '\0');  // min/max frame size
  const uint64_t packed = (static_cast<uint64_t>(sampleRate) << 44) |
                          ((static_cast<uint64_t>(channels - 1) & 0x7) << 41) |
                          ((static_cast<uint64_t>(bits - 1) & 0x1F) << 36) |
                          (totalSamples & 0xFFFFFFFFFULL);
  out += be64(packed);
  return out;
}

Bytes vorbisBody(const std::vector<std::string>& comments) {
  const std::string vendor = "test-vendor";
  Bytes out = le32(static_cast<uint32_t>(vendor.size())) + vendor;
  out += le32(static_cast<uint32_t>(comments.size()));
  for (const auto& comment : comments) {
    out += le32(static_cast<uint32_t>(comment.size()));
    out += comment;
  }
  return out;
}

Bytes flacPictureBody(int type, const std::string& mime, const Bytes& image) {
  Bytes out = be32(static_cast<uint32_t>(type));
  out += be32(static_cast<uint32_t>(mime.size())) + mime;
  out += be32(0);                         // empty description
  out += be32(16) + be32(16) + be32(24) + be32(0);  // w, h, depth, colors
  out += be32(static_cast<uint32_t>(image.size())) + image;
  return out;
}

// ── Ogg ────────────────────────────────────────────────────────────────────
Bytes oggPage(uint32_t serial, uint32_t sequence, uint64_t granule, uint8_t headerType,
              const std::vector<Bytes>& packets) {
  Bytes body;
  Bytes segments;
  for (const auto& packet : packets) {
    size_t offset = 0;
    while (packet.size() - offset >= 255) {
      segments.push_back(static_cast<char>(255));
      body.append(packet, offset, 255);
      offset += 255;
    }
    segments.push_back(static_cast<char>(packet.size() - offset));
    body.append(packet, offset, packet.size() - offset);
  }
  Bytes out = "OggS";
  out.push_back('\0');  // stream structure version
  out.push_back(static_cast<char>(headerType));
  out += le64(granule);
  out += le32(serial);
  out += le32(sequence);
  out += le32(0);  // CRC (unused by the parser)
  out.push_back(static_cast<char>(segments.size()));
  out += segments;
  out += body;
  return out;
}

Bytes vorbisIdHeader(int channels, uint32_t rate) {
  Bytes out("\x01vorbis", 7);
  out += le32(0);  // version
  out.push_back(static_cast<char>(channels));
  out += le32(rate);
  out += le32(0) + le32(128000) + le32(0);  // max/nominal/min bitrate
  out.push_back(static_cast<char>(0xB8));   // blocksize
  out.push_back('\x01');                    // framing bit
  return out;
}

Bytes vorbisCommentPacket(const std::vector<std::string>& comments) {
  Bytes out("\x03vorbis", 7);
  out += vorbisBody(comments);
  out.push_back('\x01');  // framing bit
  return out;
}

Bytes opusHead(int channels) {
  Bytes out("OpusHead", 8);
  out.push_back('\x01');                       // version
  out.push_back(static_cast<char>(channels));  // channel count
  out += le16(312);                            // pre-skip
  out += le32(44100);                          // input sample rate
  out += le16(0);                              // output gain
  out.push_back('\0');                         // mapping family
  return out;
}

Bytes opusTags(const std::vector<std::string>& comments) {
  Bytes out("OpusTags", 8);
  out += vorbisBody(comments);
  return out;
}

// ── MP4 ────────────────────────────────────────────────────────────────────
Bytes atom(const std::string& type, const Bytes& body) {
  return be32(static_cast<uint32_t>(8 + body.size())) + type + body;
}

Bytes mp4Mvhd(uint32_t timescale, uint32_t duration) {
  Bytes body(4, '\0');  // version + flags
  body += be32(0) + be32(0);  // creation, modification
  body += be32(timescale) + be32(duration);
  return atom("mvhd", body);
}

Bytes mp4SoundEntry(uint16_t channels, uint16_t bits, uint32_t rate) {
  Bytes entry(6, '\0');           // reserved
  entry += be16(1);               // data reference index
  entry += be16(0) + be16(0);     // version, revision
  entry += be32(0);               // vendor
  entry += be16(channels) + be16(bits);
  entry += be16(0) + be16(0);     // compression id, packet size
  entry += be32(rate << 16);      // 16.16 fixed point
  return atom("mp4a", entry);
}

Bytes mp4Stsd(uint16_t channels, uint16_t bits, uint32_t rate) {
  Bytes body(4, '\0');  // version + flags
  body += be32(1);      // entry count
  body += mp4SoundEntry(channels, bits, rate);
  return atom("stsd", body);
}

Bytes mp4DataText(const std::string& text) { return atom("data", be32(1) + be32(0) + text); }

Bytes mp4Item(const std::string& type, const Bytes& dataAtom) { return atom(type, dataAtom); }

Bytes mp4Ilst(const Bytes& items) { return atom("ilst", items); }

Bytes mp4Udta(const Bytes& ilst) { return atom("udta", atom("meta", Bytes(4, '\0') + ilst)); }

Bytes mp4File(const Bytes& moovBody) {
  Bytes out = atom("ftyp", Bytes("M4A \0\0\0\0", 8));
  out += atom("mdat", rep(0x55, 32));  // audio payload is irrelevant here
  out += atom("moov", moovBody);
  return out;
}

// ── WAV / AIFF / ADTS ─────────────────────────────────────────────────────
Bytes wavFmtBody(uint16_t channels, uint32_t rate, uint16_t bits) {
  const uint32_t blockAlign = channels * (bits / 8);
  const uint32_t byteRate = rate * blockAlign;
  return le16(1) + le16(channels) + le32(rate) + le32(byteRate) + le16(blockAlign) +
         le16(bits);
}

Bytes wavFile(uint16_t channels, uint32_t rate, uint16_t bits, uint32_t dataBytes) {
  Bytes fmt = "fmt ";
  fmt += le32(16);
  fmt += wavFmtBody(channels, rate, bits);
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

Bytes extended80(uint16_t signExponent, uint64_t mantissa) {
  return be16(signExponent) + be64(mantissa);
}

Bytes aiffFile(uint16_t channels, uint32_t frames, uint16_t bits, double rate) {
  // 80-bit extended encoding of an integer-ish sample rate.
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
  comm += extended80(static_cast<uint16_t>(16383 + exponent), mant);
  Bytes ssnd = "SSND";
  const Bytes audioBytes = rep(0, 64);
  ssnd += be32(static_cast<uint32_t>(8 + audioBytes.size()));
  ssnd += be32(0) + be32(0);  // offset, block size
  ssnd += audioBytes;
  Bytes out = "FORM";
  out += be32(static_cast<uint32_t>(4 + comm.size() + ssnd.size()));
  out += "AIFF";
  out += comm + ssnd;
  return out;
}

Bytes adtsFrame(uint32_t frameBytes, uint8_t channelConfig) {
  // AAC-LC, 44.1 kHz (rate index 4), protection absent.
  Bytes out(7, '\0');
  out[0] = static_cast<char>(0xFF);
  out[1] = static_cast<char>(0xF1);
  out[2] = static_cast<char>(0x40 | (4 << 2) | ((channelConfig >> 2) & 0x1));
  out[3] = static_cast<char>(((channelConfig & 0x3) << 6) | ((frameBytes >> 11) & 0x3));
  out[4] = static_cast<char>((frameBytes >> 3) & 0xFF);
  out[5] = static_cast<char>(((frameBytes & 0x7) << 5) | ((0x7FF >> 6) & 0x1F));
  out[6] = static_cast<char>(((0x7FF & 0x3F) << 2));
  out += rep(0, frameBytes - 7);
  return out;
}

bool near(double actual, double expected, double epsilon = 1e-6) {
  return std::fabs(actual - expected) <= epsilon;
}

}  // namespace

// ── ID3v2 ──────────────────────────────────────────────────────────────────
FP_TEST(meta_id3v23_text_frames) {
  Bytes frames;
  frames += id3Frame("TIT2", id3Text(0, "A Title"), 3);
  frames += id3Frame("TPE1", id3Text(0, "An Artist"), 3);
  frames += id3Frame("TALB", id3Text(0, "An Album"), 3);
  frames += id3Frame("TYER", id3Text(0, "1999"), 3);
  frames += id3Frame("TCON", id3Text(0, "Jazz"), 3);
  frames += id3Frame("TRCK", id3Text(0, "3/12"), 3);
  frames += id3Frame("TPOS", id3Text(0, "1/2"), 3);
  const Bytes tag = id3Tag(3, frames);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK(info.present);
  FP_CHECK(info.parsed);
  FP_CHECK_EQ(info.tagBytes, tag.size());
  FP_CHECK_EQ(info.tags["title"], "A Title");
  FP_CHECK_EQ(info.tags["artist"], "An Artist");
  FP_CHECK_EQ(info.tags["album"], "An Album");
  FP_CHECK_EQ(info.tags["year"], "1999");
  FP_CHECK_EQ(info.tags["genre"], "Jazz");
  FP_CHECK_EQ(info.tags["track"], "3/12");
  FP_CHECK_EQ(info.tags["disc"], "1/2");
}

FP_TEST(meta_id3v24_text_frames) {
  Bytes frames;
  frames += id3Frame("TIT2", id3Text(3, "V4 Title"), 4);
  frames += id3Frame("TPE1", id3Text(3, "V4 Artist"), 4);
  const Bytes tag = id3Tag(4, frames);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK_EQ(info.tags["title"], "V4 Title");
  FP_CHECK_EQ(info.tags["artist"], "V4 Artist");
}

FP_TEST(meta_id3v23_extended_header) {
  // Metadata.swift:307-357: the extended-header flag lives in byte 5, and the
  // v2.3 size field excludes itself (skip = rawSize + 4).
  Bytes frames;
  frames += id3Frame("TIT2", id3Text(0, "Extended Title"), 3);
  Bytes body = be32(6);          // extended header size, excluding itself
  body += Bytes(2, '\0');        // flag bytes
  body += Bytes(4, '\0');        // padding
  body += frames;
  const Bytes tag = id3Tag(3, body, 0x40);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK(info.parsed);
  FP_CHECK_EQ(info.tags["title"], "Extended Title");
}

FP_TEST(meta_id3v24_extended_header) {
  // v2.4 extended header counts itself (skip = rawSize).
  Bytes frames;
  frames += id3Frame("TIT2", id3Text(0, "V4 Extended"), 4);
  Bytes body = synchsafe(6);
  body += Bytes(2, '\0');
  body += frames;
  const Bytes tag = id3Tag(4, body, 0x40);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK(info.parsed);
  FP_CHECK_EQ(info.tags["title"], "V4 Extended");
}

FP_TEST(meta_id3_txxx_replaygain) {
  Bytes frames;
  frames += id3Frame("TXXX", id3Txxx("REPLAYGAIN_TRACK_GAIN", "-7.23 dB"), 3);
  frames += id3Frame("TXXX", id3Txxx("replaygain_track_peak", "0.987654"), 3);
  const Bytes tag = id3Tag(3, frames);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK_EQ(info.tags.count("replaygain_track_gain"), 1u);
  FP_CHECK_EQ(info.tags["replaygain_track_gain"], "-7.23 dB");
  FP_CHECK_EQ(info.tags["replaygain_track_peak"], "0.987654");
}

FP_TEST(meta_id3_apic_prefers_front_cover) {
  const Bytes icon = rep(0x11, 8);
  const Bytes front = rep(0xAB, 64);
  Bytes frames;
  frames += id3Frame("APIC", id3Apic(1, "image/png", icon), 3);
  frames += id3Frame("APIC", id3Apic(3, "image/jpeg", front), 3);
  const Bytes tag = id3Tag(3, frames);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK(info.hasArtwork);
  FP_CHECK_EQ(info.artwork.bytes, front);
  FP_CHECK_EQ(info.artwork.mime, "image/jpeg");
}

FP_TEST(meta_id3_apic_rejects_malformed) {
  Artwork artwork;
  // Unterminated MIME string.
  Bytes noMimeTerminator(1, '\0');
  noMimeTerminator += "image/jpeg";
  FP_CHECK(!detail::decodeId3Apic(reinterpret_cast<const uint8_t*>(noMimeTerminator.data()),
                                  noMimeTerminator.size(), &artwork));
  // A picture with a type but no image bytes.
  Bytes emptyPicture(1, '\0');
  emptyPicture += "image/jpeg";
  emptyPicture.push_back('\0');
  emptyPicture.push_back('\x03');
  emptyPicture.push_back('\0');
  FP_CHECK(!detail::decodeId3Apic(reinterpret_cast<const uint8_t*>(emptyPicture.data()),
                                  emptyPicture.size(), &artwork));
  FP_CHECK(artwork.bytes.empty());
  // Artwork above the 32 MiB cap is refused instead of allocated into out.
  Bytes oversized(detail::kMaxArtworkBytes + 16, '\0');
  oversized[0] = '\0';
  oversized.replace(1, 10, "image/jpeg");
  oversized[11] = '\0';
  oversized[12] = '\x03';
  oversized[13] = '\0';
  FP_CHECK(!detail::decodeId3Apic(reinterpret_cast<const uint8_t*>(oversized.data()),
                                  oversized.size(), &artwork));
  FP_CHECK(artwork.bytes.empty());
}

FP_TEST(meta_id3_uslt_lyrics) {
  Bytes uslt(1, '\x03');
  uslt += "eng";
  uslt.push_back('\0');
  uslt += "First line\nsecond line";
  Bytes frames = id3Frame("USLT", uslt, 3);
  const Bytes tag = id3Tag(3, frames);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK_EQ(info.lyrics, "First line\nsecond line");
}

FP_TEST(meta_id3_sylt_becomes_lrc) {
  // Metadata.swift:258-288 — SYLT is rendered as LRC timestamps.
  Bytes sylt(1, '\x03');
  sylt += "eng";
  sylt += Bytes(2, '\0');   // timestamp format (2 = ms), content type
  sylt.push_back('\0');     // descriptor terminator
  sylt += "Hello";
  sylt.push_back('\0');
  sylt += be32(12500);
  sylt += "World";
  sylt.push_back('\0');
  sylt += be32(20000);
  Bytes frames = id3Frame("SYLT", sylt, 3);
  detail::Id3Info info;
  const Bytes tag = id3Tag(3, frames);
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK_EQ(info.lyrics, "[00:12.50]Hello\n[00:20.00]World");
}

FP_TEST(meta_id3_text_encodings) {
  // Encoding 1: UTF-16 with a little-endian BOM.
  const Bytes utf16le = Bytes{1, '\xFF', '\xFE', 'H', 0, 'i', 0};
  FP_CHECK_EQ(detail::decodeId3TextFrame(reinterpret_cast<const uint8_t*>(utf16le.data()),
                                         utf16le.size()),
              "Hi");
  // Encoding 2: UTF-16BE.
  const Bytes utf16be = Bytes{2, 0, 'H', 0, 'i'};
  FP_CHECK_EQ(detail::decodeId3TextFrame(reinterpret_cast<const uint8_t*>(utf16be.data()),
                                         utf16be.size()),
              "Hi");
  // Encoding 3: UTF-8, multi-byte.
  const Bytes utf8 = id3Text(3, "Positron");
  FP_CHECK_EQ(detail::decodeId3TextFrame(reinterpret_cast<const uint8_t*>(utf8.data()),
                                         utf8.size()),
              "Positron");
}

FP_TEST(meta_id3_gbk_mislabeled_as_latin1) {
  // Metadata.swift:174-197: Latin-1 frames from Chinese downloaders are really
  // GBK ("周杰伦" = D6 DC BD DC C2 D7).
  const Bytes gbk = Bytes{'\xD6', '\xDC', '\xBD', '\xDC', '\xC2', '\xD7'};
  const std::string decoded = detail::decodeId3String(
      reinterpret_cast<const uint8_t*>(gbk.data()), gbk.size(), 0);
  FP_CHECK_EQ(decoded, "周杰伦");
}

FP_TEST(meta_id3_truncated_and_malformed_is_safe) {
  // Declared tag size runs past the file: the tag is unreadable, no crash.
  Bytes truncated = "ID3";
  truncated += Bytes{3, 0, 0};
  truncated += synchsafe(1000);  // claims far more than is present
  truncated += id3Frame("TIT2", id3Text(0, "Half"), 3);
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(truncated.data()),
                              truncated.size(), &info));
  FP_CHECK(info.present);
  FP_CHECK_EQ(info.tagBytes, truncated.size());  // clamped to EOF

  // A frame that claims a huge size must stop the walk, not read past the tag.
  Bytes huge;
  huge += "TIT2";
  huge += be32(0xFFFFFFF0u);
  huge += Bytes(2, '\0');
  huge += "x";
  const Bytes tag = id3Tag(3, huge);
  detail::Id3Info info2;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info2));
  FP_CHECK(info2.tags.empty());
}

FP_TEST(meta_id3_unknown_version_keeps_tag_size) {
  Bytes frames = id3Frame("TIT2", id3Text(0, "Old"), 3);
  Bytes tag = id3Tag(3, frames);
  tag[3] = 2;  // ID3v2.2, which Metadata.swift deliberately ignores
  detail::Id3Info info;
  FP_CHECK(detail::parseId3v2(reinterpret_cast<const uint8_t*>(tag.data()), tag.size(), &info));
  FP_CHECK(info.present);
  FP_CHECK(!info.parsed);
  FP_CHECK(info.tags.empty());
  FP_CHECK_EQ(info.tagBytes, tag.size());
  // Garbage that is not an ID3 tag at all.
  detail::Id3Info notTag;
  const Bytes junk(12, '\0');
  FP_CHECK(!detail::parseId3v2(reinterpret_cast<const uint8_t*>(junk.data()), junk.size(), &notTag));
}

// ── MPEG audio frames ─────────────────────────────────────────────────────
FP_TEST(meta_mpeg_frame_header_mpeg1_layer3) {
  // 0xFF 0xFB 0x90 0x00: MPEG1, Layer III, 128 kbps, 44.1 kHz, stereo.
  detail::MpegFrameHeader frame;
  FP_CHECK(detail::parseMpegFrameHeader(0xFFFB9000u, &frame));
  FP_CHECK(frame.valid);
  FP_CHECK_EQ(frame.version, 1);
  FP_CHECK_EQ(frame.layer, 3);
  FP_CHECK_EQ(frame.bitrateKbps, 128);
  FP_CHECK_EQ(frame.sampleRate, 44100);
  FP_CHECK_EQ(frame.channels, 2);
  FP_CHECK_EQ(frame.samplesPerFrame, 1152);
  FP_CHECK_EQ(frame.frameBytes, 417);
}

FP_TEST(meta_mpeg_frame_header_mpeg2_mono) {
  // 0xFF 0xF3 0x80 0xC0: MPEG2, Layer III, 64 kbps, 22.05 kHz, mono.
  detail::MpegFrameHeader frame;
  FP_CHECK(detail::parseMpegFrameHeader(0xFFF380C0u, &frame));
  FP_CHECK_EQ(frame.version, 2);
  FP_CHECK_EQ(frame.bitrateKbps, 64);
  FP_CHECK_EQ(frame.sampleRate, 22050);
  FP_CHECK_EQ(frame.channels, 1);
  FP_CHECK_EQ(frame.samplesPerFrame, 576);
  FP_CHECK_EQ(frame.frameBytes, 208);
  // Reserved layer/bitrate combinations are rejected.
  detail::MpegFrameHeader invalid;
  FP_CHECK(!detail::parseMpegFrameHeader(0xFFF18000u, &invalid));  // layer 0 = reserved
  FP_CHECK(!detail::parseMpegFrameHeader(0x00000000u, &invalid));
}

FP_TEST(meta_mp3_xing_duration) {
  Bytes frame("\xFF\xFB\x90\x00", 4);  // explicit length: the literal ends in NUL
  frame += rep(0, 32);  // MPEG1 stereo side info
  frame += "Xing";
  frame += be32(0x1);   // flags: frame count present
  frame += be32(200);   // 200 frames * 1152 / 44100 = 5.224489...
  frame.resize(417, '\0');
  detail::Mp3Info info;
  FP_CHECK(detail::parseMp3Audio(reinterpret_cast<const uint8_t*>(frame.data()), frame.size(),
                                 1000000, &info));
  FP_CHECK(info.hasFrame);
  FP_CHECK(info.fromXing);
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK(near(info.audio.duration, 200.0 * 1152.0 / 44100.0, 1e-9));
}

FP_TEST(meta_mp3_cbr_duration_fallback) {
  Bytes frame("\xFF\xFB\x90\x00", 4);  // explicit length: the literal ends in NUL
  frame.resize(417, '\0');
  detail::Mp3Info info;
  // 417000 audio bytes at 128 kbps = 26.0625 s.
  FP_CHECK(detail::parseMp3Audio(reinterpret_cast<const uint8_t*>(frame.data()), frame.size(),
                                 417000, &info));
  FP_CHECK(info.hasFrame);
  FP_CHECK(!info.fromXing);
  FP_CHECK_EQ(info.audio.bitrate, 128000);
  FP_CHECK(near(info.audio.duration, 417000.0 * 8.0 / 128000.0, 1e-9));
  // No valid frame at all -> false.
  Bytes junk = rep(0x00, 64);
  detail::Mp3Info none;
  FP_CHECK(!detail::parseMp3Audio(reinterpret_cast<const uint8_t*>(junk.data()), junk.size(), 64,
                                  &none));
}

// ── FLAC ──────────────────────────────────────────────────────────────────
FP_TEST(meta_flac_streaminfo) {
  const Bytes body = flacStreamInfoBody(44100, 2, 16, 88200);
  detail::FlacStreamInfo info;
  FP_CHECK(detail::parseFlacStreamInfo(reinterpret_cast<const uint8_t*>(body.data()), body.size(),
                                       &info));
  FP_CHECK(info.valid);
  FP_CHECK_EQ(info.sampleRate, 44100);
  FP_CHECK_EQ(info.channels, 2);
  FP_CHECK_EQ(info.bitsPerSample, 16);
  FP_CHECK_EQ(info.totalSamples, 88200u);
  // Too short: rejected rather than read out of bounds.
  detail::FlacStreamInfo shortInfo;
  FP_CHECK(!detail::parseFlacStreamInfo(reinterpret_cast<const uint8_t*>(body.data()), 17,
                                        &shortInfo));
}

FP_TEST(meta_flac_blocks_tags_and_streaminfo) {
  const Bytes file = flacBlocks({
      {0, flacStreamInfoBody(48000, 1, 24, 96000)},   // 2 s
      {4, vorbisBody({"ARTIST=Someone", "ALBUM=Some Album", "TITLE=Some Title",
                      "DATE=2004-02-01", "REPLAYGAIN_TRACK_GAIN=-7.23 dB",
                      "REPLAYGAIN_TRACK_PEAK=0.987654", "LYRICS=la la"})},
      {1, rep(0, 64)},  // PADDING
      {2, "APPL" + rep(0, 8)},  // APPLICATION: skipped
  });
  detail::BufferSource source(file);
  detail::FlacInfo info;
  FP_CHECK(detail::parseFlac(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 48000);
  FP_CHECK_EQ(info.audio.channels, 1);
  FP_CHECK_EQ(info.audio.bitsPerSample, 24);
  FP_CHECK(near(info.audio.duration, 2.0, 1e-9));
  FP_CHECK_EQ(info.tags["artist"], "Someone");
  FP_CHECK_EQ(info.tags["title"], "Some Title");
  FP_CHECK_EQ(info.tags["date"], "2004-02-01");
  FP_CHECK_EQ(info.tags["replaygain_track_gain"], "-7.23 dB");
  FP_CHECK_EQ(detail::lyricsFromTags(info.tags), "la la");
}

FP_TEST(meta_flac_picture_prefers_front_cover) {
  const Bytes icon = rep(0x11, 8);
  const Bytes front = rep(0xAB, 64);
  const Bytes file = flacBlocks({
      {6, flacPictureBody(1, "image/png", icon)},
      {6, flacPictureBody(3, "image/jpeg", front)},
  });
  detail::BufferSource source(file);
  detail::FlacInfo info;
  FP_CHECK(detail::parseFlac(source, &info));
  FP_CHECK(info.hasArtwork);
  FP_CHECK_EQ(info.artwork.bytes, front);
  FP_CHECK_EQ(info.artwork.mime, "image/jpeg");
}

FP_TEST(meta_flac_malformed_picture_rejected) {
  // Declared data length runs past the block body.
  Bytes body = be32(3) + be32(0) + be32(0) + be32(0) + be32(0) + be32(0) + be32(0) + be32(999);
  body += Bytes{'\x01', '\x02'};
  Artwork artwork;
  FP_CHECK(!detail::parseFlacPicture(reinterpret_cast<const uint8_t*>(body.data()), body.size(),
                                     &artwork, nullptr));
  // The block itself is still skipped safely by the walker.
  const Bytes file = flacBlocks({{6, body}});
  detail::BufferSource source(file);
  detail::FlacInfo info;
  FP_CHECK(detail::parseFlac(source, &info));
  FP_CHECK(!info.hasArtwork);
}

FP_TEST(meta_flac_truncated_chain_is_safe) {
  // A block header whose length runs past EOF must end the walk, not read.
  Bytes file = "fLaC";
  file += Bytes{static_cast<char>(0x04)};  // type 4, not last
  file += Bytes("\x7F\xFF\xFF", 3);       // claims ~8 MiB
  file += "ARTIST=x";
  detail::BufferSource source(file);
  detail::FlacInfo info;
  FP_CHECK(detail::parseFlac(source, &info));
  FP_CHECK(info.tags.empty());
  // Not a FLAC file at all.
  const Bytes junk = rep(0x42, 32);
  detail::BufferSource junkSource(junk);
  detail::FlacInfo junkInfo;
  FP_CHECK(!detail::parseFlac(junkSource, &junkInfo));
}

// ── Ogg Vorbis / Opus ─────────────────────────────────────────────────────
FP_TEST(meta_vorbis_comment_body) {
  const Bytes body = vorbisBody({"TITLE=A Title", "ARTIST=An Artist", "LYRICS=line one",
                                 "UNSYNCEDLYRICS=other", "BADENTRY", "=empty-key",
                                 "EMPTYVALUE="});
  detail::TagMap tags;
  FP_CHECK(detail::parseVorbisComment(reinterpret_cast<const uint8_t*>(body.data()), body.size(),
                                      &tags));
  FP_CHECK_EQ(tags["title"], "A Title");
  FP_CHECK_EQ(tags["artist"], "An Artist");
  FP_CHECK_EQ(tags["lyrics"], "line one");
  FP_CHECK_EQ(tags["unsyncedlyrics"], "other");
  FP_CHECK_EQ(tags.count("badentry"), 0u);
  FP_CHECK_EQ(tags.count(""), 0u);
  FP_CHECK_EQ(tags.count("emptyvalue"), 0u);
  FP_CHECK_EQ(detail::lyricsFromTags(tags), "line one");

  // A crafted comment count far larger than the body must terminate on bytes.
  Bytes hostile = le32(4) + "vend" + le32(0xFFFFFFFFu);
  hostile += le32(3) + "A=1";
  detail::TagMap hostileTags;
  FP_CHECK(detail::parseVorbisComment(reinterpret_cast<const uint8_t*>(hostile.data()),
                                      hostile.size(), &hostileTags));
  FP_CHECK_EQ(hostileTags["a"], "1");
}

FP_TEST(meta_ogg_vorbis_stream_duration_and_tags) {
  const Bytes idHeader = vorbisIdHeader(2, 44100);
  const Bytes comments = vorbisCommentPacket({"TITLE=Ogg Title", "REPLAYGAIN_TRACK_GAIN=-3.0 dB"});
  Bytes file = oggPage(7, 0, 0, 0, {idHeader});
  file += oggPage(7, 1, 0, 0, {comments});
  file += oggPage(7, 2, 88200, 0, {});  // last page: granule = 2 s at 44.1 kHz
  detail::BufferSource source(file);
  detail::OggInfo info;
  FP_CHECK(detail::parseOgg(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK(near(info.audio.duration, 2.0, 1e-9));
  FP_CHECK_EQ(info.tags["title"], "Ogg Title");
  FP_CHECK_EQ(info.tags["replaygain_track_gain"], "-3.0 dB");
}

FP_TEST(meta_ogg_opus_stream) {
  Bytes file = oggPage(11, 0, 0, 0, {opusHead(2)});
  file += oggPage(11, 1, 0, 0, {opusTags({"ARTIST=Opus Artist"})});
  file += oggPage(11, 2, 96000, 0, {});  // 48 kHz granule -> 2 s
  detail::BufferSource source(file);
  detail::OggInfo info;
  FP_CHECK(detail::parseOgg(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 48000);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK(near(info.audio.duration, 2.0, 1e-9));
  FP_CHECK_EQ(info.tags["artist"], "Opus Artist");
}

FP_TEST(meta_ogg_page_header_and_unknown_codec) {
  const Bytes page = oggPage(3, 5, 44100, 0x02, {Bytes("hello world")});
  detail::OggPageHeader header;
  FP_CHECK(detail::parseOggPageHeader(reinterpret_cast<const uint8_t*>(page.data()), page.size(),
                                      &header));
  FP_CHECK_EQ(header.serial, 3u);
  FP_CHECK_EQ(header.sequence, 5u);
  FP_CHECK_EQ(header.granule, 44100u);
  FP_CHECK_EQ(header.headerType, 2);
  FP_CHECK_EQ(detail::oggPageBytes(reinterpret_cast<const uint8_t*>(page.data()), page.size(),
                                   header),
              page.size());
  // Truncated page: pageBytes refuses rather than reading past the buffer.
  FP_CHECK_EQ(detail::oggPageBytes(reinterpret_cast<const uint8_t*>(page.data()), page.size() - 3,
                                   header),
              0u);

  // An Ogg stream whose first packet is not Vorbis/Opus is rejected (the app
  // whitelists audio extensions only).
  Bytes file = oggPage(1, 0, 0, 0, {Bytes("\x80theora", 7)});
  detail::BufferSource source(file);
  detail::OggInfo info;
  FP_CHECK(!detail::parseOgg(source, &info));
}

// ── MP4 / M4A ─────────────────────────────────────────────────────────────
FP_TEST(meta_mp4_mvhd_duration) {
  const Bytes moov = mp4Mvhd(1000, 2500);  // 2.5 s
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), &info));
  FP_CHECK(info.hasMoov);
  FP_CHECK(near(info.audio.duration, 2.5, 1e-9));
  // 64-bit version 1 mvhd.
  Bytes body(4, '\0');
  body[0] = 1;
  body += be64(0) + be64(0) + be32(48000) + be64(48000 * 3);
  const Bytes mvhd1 = atom("mvhd", body);
  detail::Mp4Info info1;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(mvhd1.data()),
                                mvhd1.size(), &info1));
  FP_CHECK(near(info1.audio.duration, 3.0, 1e-9));
}

FP_TEST(meta_mp4_stsd_sample_rate_channels) {
  // trak/mdia/minf/stbl/stsd nesting, as ffmpeg writes it.
  const Bytes stsd = mp4Stsd(2, 16, 44100);
  const Bytes trak = atom("trak", atom("mdia", atom("minf", atom("stbl", stsd))));
  const Bytes moov = mp4Mvhd(1000, 1000) + trak;
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), &info));
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK_EQ(info.audio.bitsPerSample, 16);
}

FP_TEST(meta_mp4_ilst_text_tags) {
  Bytes items;
  items += mp4Item("\xA9nam", mp4DataText("An MP4 Title"));
  items += mp4Item("\xA9" "ART", mp4DataText("An MP4 Artist"));
  items += mp4Item("\xA9" "alb", mp4DataText("An MP4 Album"));
  items += mp4Item("\xA9" "gen", mp4DataText("Electronic"));
  items += mp4Item("\xA9" "day", mp4DataText("2018-06-01"));
  items += mp4Item("\xA9" "lyr", mp4DataText("mp4 lyrics"));
  const Bytes moov = mp4Mvhd(1000, 1000) + mp4Udta(mp4Ilst(items));
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), &info));
  FP_CHECK_EQ(info.tags["title"], "An MP4 Title");
  FP_CHECK_EQ(info.tags["artist"], "An MP4 Artist");
  FP_CHECK_EQ(info.tags["album"], "An MP4 Album");
  FP_CHECK_EQ(info.tags["genre"], "Electronic");
  FP_CHECK_EQ(info.tags["year"], "2018-06-01");
  FP_CHECK_EQ(info.lyrics, "mp4 lyrics");
}

FP_TEST(meta_mp4_trkn_disk_and_cover) {
  Bytes trknData = be32(0) + be32(0) + be16(0) + be16(3) + be16(9) + be16(0);
  Bytes diskData = be32(0) + be32(0) + be16(0) + be16(1) + be16(2);
  const Bytes jpeg = Bytes{'\xFF', '\xD8', '\xFF', '\xE0', '\x00', '\x10'} + rep(0x22, 10);
  Bytes covrData = be32(13) + be32(0) + jpeg;
  Bytes items;
  items += mp4Item("trkn", atom("data", trknData));
  items += mp4Item("disk", atom("data", diskData));
  items += mp4Item("covr", atom("data", covrData));
  const Bytes moov = mp4Udta(mp4Ilst(items));
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), &info));
  FP_CHECK_EQ(info.tags["track"], "3");
  FP_CHECK_EQ(info.tags["disc"], "1");
  FP_CHECK(info.hasArtwork);
  FP_CHECK_EQ(info.artwork.bytes, jpeg);
  FP_CHECK_EQ(info.artwork.mime, "image/jpeg");
}

FP_TEST(meta_mp4_freeform_replaygain) {
  auto freeform = [](const std::string& name, const std::string& value) {
    Bytes body;
    body += atom("mean", be32(0) + std::string("com.apple.iTunes"));
    body += atom("name", be32(0) + name);
    body += atom("data", be32(1) + be32(0) + value);
    return atom("----", body);
  };
  Bytes items;
  items += freeform("replaygain_track_gain", "-6.50 dB");
  items += freeform("replaygain_track_peak", "1.000000");
  const Bytes moov = mp4Udta(mp4Ilst(items));
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4Moov(reinterpret_cast<const uint8_t*>(moov.data()), moov.size(), &info));
  FP_CHECK_EQ(info.tags["replaygain_track_gain"], "-6.50 dB");
  FP_CHECK_EQ(info.tags["replaygain_track_peak"], "1.000000");
}

FP_TEST(meta_mp4_file_with_moov_at_end) {
  // iTunes/ffmpeg place moov after mdat; the top-level walker must find it.
  Bytes moov = mp4Mvhd(600, 1200);
  moov += mp4Udta(mp4Ilst(mp4Item("\xA9" "nam", mp4DataText("Late Moov"))));
  const Bytes file = mp4File(moov);
  detail::BufferSource source(file);
  detail::Mp4Info info;
  FP_CHECK(detail::parseMp4(source, &info));
  FP_CHECK(info.hasMoov);
  FP_CHECK(near(info.audio.duration, 2.0, 1e-9));
  FP_CHECK_EQ(info.tags["title"], "Late Moov");

  // No moov at all -> not a usable MP4.
  Bytes noMoov = atom("ftyp", Bytes("M4A \0\0\0\0", 8)) + atom("mdat", rep(0x55, 16));
  detail::BufferSource missingSource(noMoov);
  detail::Mp4Info missing;
  FP_CHECK(!detail::parseMp4(missingSource, &missing));
}

// ── WAV / AIFF / ADTS ─────────────────────────────────────────────────────
FP_TEST(meta_wav_fmt_and_data) {
  const Bytes file = wavFile(2, 44100, 16, 176400);  // one second of CD stereo
  detail::BufferSource source(file);
  detail::PcmInfo info;
  FP_CHECK(detail::parseWav(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK_EQ(info.audio.bitsPerSample, 16);
  FP_CHECK_EQ(info.audio.bitrate, 1411200);
  FP_CHECK(near(info.audio.duration, 1.0, 1e-9));
}

FP_TEST(meta_wav_list_info_tags) {
  Bytes listPayload = "INFO";
  auto infoItem = [](const std::string& id, const std::string& text) {
    Bytes out = id;
    out += le32(static_cast<uint32_t>(text.size() + 1));
    out += text;
    out.push_back('\0');
    if ((text.size() + 1) % 2 != 0) out.push_back('\0');  // word alignment
    return out;
  };
  listPayload += infoItem("INAM", "Wav Title");
  listPayload += infoItem("IART", "Wav Artist");
  listPayload += infoItem("IPRD", "Wav Album");
  Bytes chunks = "fmt ";
  chunks += le32(16);
  chunks += wavFmtBody(1, 22050, 8);
  chunks += "LIST";
  chunks += le32(static_cast<uint32_t>(listPayload.size()));
  chunks += listPayload;
  Bytes file = "RIFF";
  file += le32(static_cast<uint32_t>(4 + chunks.size()));
  file += "WAVE";
  file += chunks;
  detail::BufferSource source(file);
  detail::PcmInfo info;
  FP_CHECK(detail::parseWav(source, &info));
  FP_CHECK_EQ(info.tags["title"], "Wav Title");
  FP_CHECK_EQ(info.tags["artist"], "Wav Artist");
  FP_CHECK_EQ(info.tags["album"], "Wav Album");
}

FP_TEST(meta_aiff_comm_chunk) {
  const Bytes file = aiffFile(2, 88200, 16, 44100.0);
  detail::BufferSource source(file);
  detail::PcmInfo info;
  FP_CHECK(detail::parseAiff(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK_EQ(info.audio.bitsPerSample, 16);
  FP_CHECK_EQ(info.audio.totalSamples, 88200u);
  FP_CHECK(near(info.audio.duration, 2.0, 1e-5));
  // Not a FORM/AIFF file.
  const Bytes junk = rep(0x42, 32);
  detail::BufferSource junkSource(junk);
  detail::PcmInfo junkInfo;
  FP_CHECK(!detail::parseAiff(junkSource, &junkInfo));
}

FP_TEST(meta_extended80_sample_rate) {
  double rate = 0.0;
  const Bytes encoded = extended80(static_cast<uint16_t>(16383 + 15), 44100ull << 48);
  FP_CHECK(detail::decodeExtended80(reinterpret_cast<const uint8_t*>(encoded.data()),
                                    encoded.size(), &rate));
  FP_CHECK(near(rate, 44100.0, 1e-6));
  const Bytes zero = rep(0, 10);
  FP_CHECK(detail::decodeExtended80(reinterpret_cast<const uint8_t*>(zero.data()), zero.size(),
                                    &rate));
  FP_CHECK(near(rate, 0.0, 1e-12));
  FP_CHECK(!detail::decodeExtended80(reinterpret_cast<const uint8_t*>(zero.data()), 9, &rate));
}

FP_TEST(meta_adts_stream_duration) {
  Bytes file;
  for (int i = 0; i < 10; ++i) file += adtsFrame(100, 2);  // 10 x 100-byte frames
  detail::BufferSource source(file);
  detail::AdtsInfo info;
  FP_CHECK(detail::parseAdts(source, &info));
  FP_CHECK_EQ(info.audio.sampleRate, 44100);
  FP_CHECK_EQ(info.audio.channels, 2);
  FP_CHECK(near(info.audio.duration, 10.0 * 1024.0 / 44100.0, 1e-9));
  // An ADTS file with an ID3v2 tag in front still parses.
  Bytes withTag = id3Tag(3, id3Frame("TIT2", id3Text(3, "Tagged"), 3)) + file;
  detail::BufferSource taggedSource(withTag);
  detail::AdtsInfo tagged;
  FP_CHECK(detail::parseAdts(taggedSource, &tagged));
  FP_CHECK_EQ(tagged.audio.sampleRate, 44100);
  // Garbage is rejected.
  const Bytes junk = rep(0x00, 128);
  detail::BufferSource junkSource(junk);
  detail::AdtsInfo junkInfo;
  FP_CHECK(!detail::parseAdts(junkSource, &junkInfo));
}

// ── Text / value helpers ──────────────────────────────────────────────────
FP_TEST(meta_replaygain_value_parsing) {
  double value = 0.0;
  FP_CHECK(detail::parseReplayGainValue("-7.23 dB", &value));
  FP_CHECK(near(value, -7.23, 1e-12));
  FP_CHECK(detail::parseReplayGainValue("+1.50 dB", &value));
  FP_CHECK(near(value, 1.5, 1e-12));
  FP_CHECK(detail::parseReplayGainValue("0.987654", &value));
  FP_CHECK(near(value, 0.987654, 1e-12));
  FP_CHECK(detail::parseReplayGainValue("  2,5 dB ", &value));  // comma decimal
  FP_CHECK(near(value, 2.5, 1e-12));
  // U+2212 MINUS SIGN.
  FP_CHECK(detail::parseReplayGainValue("\xE2\x88\x92" "3.0 dB", &value));
  FP_CHECK(near(value, -3.0, 1e-12));
  FP_CHECK(!detail::parseReplayGainValue("loud", &value));
  FP_CHECK(!detail::parseReplayGainValue("", &value));
  FP_CHECK(!detail::parseReplayGainValue(".", &value));
}

FP_TEST(meta_text_trim_and_sanitize) {
  FP_CHECK_EQ(detail::trimWhitespace("  \t hello \r\n "), "hello");
  FP_CHECK_EQ(detail::trimWhitespace("\xE3\x80\x80wide\xE3\x80\x80"), "wide");  // U+3000
  FP_CHECK(detail::isBlank(" \t\n"));
  FP_CHECK(!detail::isBlank("x"));
  // Invalid UTF-8 becomes U+FFFD instead of reading out of bounds.
  const Bytes bad = Bytes{'a', '\xFF', 'b'};
  FP_CHECK_EQ(detail::sanitizeUtf8(reinterpret_cast<const uint8_t*>(bad.data()), bad.size()),
              "a\xEF\xBF\xBD" "b");
  // Latin-1 conversion for ID3 enc=0.
  const Bytes latin1 = Bytes{'A', '\xE9'};  // "Aé"
  FP_CHECK_EQ(detail::latin1ToUtf8(reinterpret_cast<const uint8_t*>(latin1.data()),
                                   latin1.size()),
              "A\xC3\xA9");
}

// ── Robustness: untrusted bytes must never read out of bounds ─────────────
FP_TEST(meta_random_and_mutated_bytes_never_crash) {
  // Deterministic LCG: reproducible fuzzing without a dependency.
  uint64_t state = 0x9E3779B97F4A7C15ull;
  auto next = [&state]() {
    state = state * 6364136223846793005ull + 1442695040888963407ull;
    return static_cast<uint32_t>(state >> 33);
  };
  auto exercise = [](const Bytes& buffer) {
    detail::Id3Info id3;
    detail::parseId3v2(reinterpret_cast<const uint8_t*>(buffer.data()), buffer.size(), &id3);
    detail::BufferSource source(buffer);
    detail::FlacInfo flac;
    detail::parseFlac(source, &flac);
    detail::OggInfo ogg;
    detail::parseOgg(source, &ogg);
    detail::Mp4Info mp4;
    detail::parseMp4(source, &mp4);
    detail::PcmInfo wav;
    detail::parseWav(source, &wav);
    detail::PcmInfo aiff;
    detail::parseAiff(source, &aiff);
    detail::AdtsInfo adts;
    detail::parseAdts(source, &adts);
    detail::Mp3Info mp3;
    detail::parseMp3Audio(reinterpret_cast<const uint8_t*>(buffer.data()), buffer.size(),
                          static_cast<int64_t>(buffer.size()), &mp3);
  };

  // Pure random buffers.
  for (int iteration = 0; iteration < 200; ++iteration) {
    const size_t len = next() % 4096;
    Bytes buffer;
    buffer.reserve(len);
    for (size_t i = 0; i < len; ++i) buffer.push_back(static_cast<char>(next() & 0xff));
    exercise(buffer);
  }

  // Valid fixtures with a few random bit flips: reaches the parsers' interior
  // while keeping the container magic so the walk actually runs.
  const Bytes seeds[] = {
      id3Tag(3, id3Frame("TIT2", id3Text(0, "Seed"), 3) +
                     id3Frame("APIC", id3Apic(3, "image/jpeg", rep(0xAA, 32)), 3) +
                     id3Frame("TXXX", id3Txxx("REPLAYGAIN_TRACK_GAIN", "-1 dB"), 3)),
      flacBlocks({{0, flacStreamInfoBody(44100, 2, 16, 44100)},
                  {4, vorbisBody({"TITLE=Seed", "LYRICS=la"})},
                  {6, flacPictureBody(3, "image/jpeg", rep(0xBB, 16))}}),
      mp4File(mp4Mvhd(1000, 1000) +
              atom("udta", atom("meta", Bytes(4, '\0') +
                                           mp4Ilst(mp4Item("\xA9" "nam", mp4DataText("Seed")))))),
      wavFile(2, 44100, 16, 256),
      aiffFile(2, 1000, 16, 44100.0),
      adtsFrame(100, 2),
  };
  for (const Bytes& seed : seeds) {
    for (int mutation = 0; mutation < 40; ++mutation) {
      Bytes mutated = seed;
      const int flips = 1 + static_cast<int>(next() % 8);
      for (int flip = 0; flip < flips && !mutated.empty(); ++flip) {
        const size_t at = next() % mutated.size();
        mutated[at] = static_cast<char>(mutated[at] ^ (1u << (next() % 8)));
      }
      exercise(mutated);
    }
  }
}
