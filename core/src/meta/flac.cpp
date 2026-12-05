// FreePlayer core — FLAC metadata blocks.
//
// Metadata.swift:79-169 hand-parsed FLAC because AVFoundation surfaced neither
// the VORBIS_COMMENT block (tags/lyrics) nor a PICTURE block (cover art). The
// C++ port additionally reads STREAMINFO (rate/channels/bits/sample count,
// replacing AVFoundation's format description) and keeps the same one-pass,
// fully bounds-checked block walk.
#include <algorithm>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

// A vorbis comment block carries lyrics/tags; anything past this is either a
// corrupted length or a cover we cap separately.
constexpr size_t kMaxVorbisCommentBlockBytes = 16u * 1024u * 1024u;

}  // namespace

bool parseFlacStreamInfo(const uint8_t* p, size_t len, FlacStreamInfo* out) {
  // STREAMINFO (34 bytes incl. the trailing MD5; the 18 bytes parsed here are
  // all big-endian): min/max block size (u16 each),
  // min/max frame size (u24 each), then 20 bits sample rate, 3 bits
  // channels-1, 5 bits bits-per-sample-1, 36 bits total samples.
  if (!p || len < 18 || !out) return false;
  *out = FlacStreamInfo{};
  out->minBlockSize = getBe16(p);
  out->maxBlockSize = getBe16(p + 2);
  const uint64_t packed = getBe64(p + 10);
  out->sampleRate = static_cast<int>((packed >> 44) & 0xFFFFF);
  out->channels = static_cast<int>(((packed >> 41) & 0x7) + 1);
  out->bitsPerSample = static_cast<int>(((packed >> 36) & 0x1F) + 1);
  out->totalSamples = packed & 0xFFFFFFFFFULL;  // 36 bits
  out->valid = out->sampleRate > 0;
  return out->valid;
}

bool parseFlacPicture(const uint8_t* p, size_t len, Artwork* out, int* pictureType) {
  // Metadata.swift:151-169: type(4) | MIME(4+len) | description(4+len) |
  // width/height/depth/colors(4 each) | data length(4) | data.
  if (!p || len < 8 || !out) return false;
  const uint32_t kind = getBe32(p);
  const uint32_t mimeLen = getBe32(p + 4);
  if (mimeLen > len - 8) return false;
  size_t cursor = 8 + static_cast<size_t>(mimeLen);
  if (cursor + 4 > len) return false;
  const uint32_t descLen = getBe32(p + cursor);
  cursor += 4;
  if (descLen > len - cursor) return false;
  cursor += static_cast<size_t>(descLen);
  if (cursor + 20 > len) return false;  // w/h/depth/colors + data length
  const uint32_t dataLen = getBe32(p + cursor + 16);
  cursor += 20;
  if (dataLen == 0 || dataLen > kMaxArtworkBytes) return false;
  if (static_cast<size_t>(dataLen) > len - cursor) return false;
  const std::string mime =
      trimWhitespace(latin1ToUtf8(p + 8, static_cast<size_t>(mimeLen)));
  out->bytes.assign(reinterpret_cast<const char*>(p + cursor), dataLen);
  out->mime = mime.empty() ? sniffImageMime(out->bytes) : mime;
  if (pictureType) *pictureType = static_cast<int>(kind);
  return true;
}

bool parseFlac(const ByteSource& src, FlacInfo* out) {
  // Metadata.swift:84-111: "fLaC" then a chain of metadata blocks, each with a
  // 4-byte header (last-block flag + 7-bit type, 24-bit big-endian length).
  if (!out) return false;
  *out = FlacInfo{};
  const int64_t fileSize = src.size();
  if (fileSize < 8) return false;
  std::string marker;
  if (!src.read(0, 4, &marker) || marker != "fLaC") return false;

  int64_t pos = 4;
  bool last = false;
  size_t steps = 0;
  int pictureType = -1;
  while (!last) {
    if (++steps > kMaxWalkSteps) break;
    if (pos + 4 > fileSize) break;  // truncated metadata chain
    std::string header;
    if (!src.read(pos, 4, &header)) break;
    const auto* headerBytes = reinterpret_cast<const uint8_t*>(header.data());
    last = (headerBytes[0] & 0x80) != 0;
    const int type = headerBytes[0] & 0x7F;
    const uint32_t blockLen = getBe24(headerBytes + 1);
    pos += 4;
    out->audioOffset = static_cast<size_t>(pos);
    if (static_cast<int64_t>(blockLen) > fileSize - pos) break;  // lies past EOF

    if (type == 0) {  // STREAMINFO
      std::string body;
      if (src.read(pos, std::min<size_t>(blockLen, 34), &body) && body.size() >= 18) {
        FlacStreamInfo info;
        if (parseFlacStreamInfo(reinterpret_cast<const uint8_t*>(body.data()), body.size(), &info)) {
          out->audio.sampleRate = info.sampleRate;
          out->audio.channels = info.channels;
          out->audio.bitsPerSample = info.bitsPerSample;
          out->audio.totalSamples = info.totalSamples;
          if (info.totalSamples > 0 && info.sampleRate > 0) {
            out->audio.duration = static_cast<double>(info.totalSamples) / info.sampleRate;
          }
        }
      }
    } else if (type == 4) {  // VORBIS_COMMENT
      if (blockLen <= kMaxVorbisCommentBlockBytes) {
        std::string body;
        if (src.read(pos, blockLen, &body)) {
          TagMap tags;
          if (parseVorbisComment(reinterpret_cast<const uint8_t*>(body.data()), body.size(), &tags)) {
            out->tags = std::move(tags);
          }
        }
      }
    } else if (type == 6) {  // PICTURE
      // Leave room for the block's own bookkeeping; the artwork cap is enforced
      // inside parseFlacPicture for the image payload itself.
      if (blockLen <= kMaxArtworkBytes + 4096u) {
        std::string body;
        if (src.read(pos, blockLen, &body)) {
          Artwork artwork;
          int kind = -1;
          if (parseFlacPicture(reinterpret_cast<const uint8_t*>(body.data()), body.size(), &artwork,
                               &kind) &&
              (!out->hasArtwork || (kind == 3 && pictureType != 3))) {
            // Prefer the front cover (type 3); otherwise the first picture the
            // file offers (Metadata.swift:99-107).
            out->artwork = std::move(artwork);
            out->hasArtwork = true;
            pictureType = kind;
          }
        }
      }
    }
    // PADDING (1), APPLICATION (2), SEEKTABLE (3), CUESHEET (5) and reserved
    // types are skipped by length only.
    pos += blockLen;
    out->audioOffset = static_cast<size_t>(pos);
  }
  return true;
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
