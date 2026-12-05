// FreePlayer core — raw AAC (ADTS) streams.
//
// The audio whitelist accepts bare ".aac" files, which are ADTS frame streams,
// not MP4 containers. AVFoundation decoded them; the C++ port derives
// rate/channels from the ADTS fixed header and duration from the average frame
// length (ADTS carries no index — a VBR stream without an ID3 byte count can
// only be estimated, same caveat as the Swift fallback).
#include <algorithm>
#include <cmath>
#include <cstring>

#include "meta_internal.hpp"

namespace fp {
namespace meta {
namespace detail {

namespace {

constexpr int kMaxFramesSampled = 1024;

const int kAdtsSampleRates[13] = {96000, 88200, 64000, 48000, 44100, 32000,
                                  24000, 22050, 16000, 12000, 11025, 8000, 7350};

// channel_configuration -> channel count (7 means 7.1 = 8 channels).
const int kAdtsChannels[8] = {0, 1, 2, 3, 4, 5, 6, 8};

}  // namespace

bool parseAdtsFrameHeader(const uint8_t* p, size_t len, int* sampleRate, int* channels,
                          int* frameBytes) {
  if (!p || len < 7) return false;
  if (p[0] != 0xFF || (p[1] & 0xF0) != 0xF0) return false;  // 12-bit sync word
  if ((p[1] & 0x06) != 0) return false;                     // layer must be 0
  const int rateIndex = (p[2] >> 2) & 0x0F;
  if (rateIndex >= 13) return false;
  const int channelConfig = ((p[2] & 0x01) << 2) | ((p[3] >> 6) & 0x03);
  const int length = ((p[3] & 0x03) << 11) | (p[4] << 3) | ((p[5] >> 5) & 0x07);
  if (length < 7) return false;
  if (sampleRate) *sampleRate = kAdtsSampleRates[rateIndex];
  if (channels) *channels = channelConfig < 8 ? kAdtsChannels[channelConfig] : 0;
  if (frameBytes) *frameBytes = length;
  return true;
}

bool parseAdts(const ByteSource& src, AdtsInfo* out) {
  if (!out) return false;
  *out = AdtsInfo{};
  const int64_t fileSize = src.size();
  if (fileSize < 7) return false;

  // iTunes writes an ID3v2 tag in front of raw AAC; skip it.
  int64_t start = 0;
  {
    const size_t headLen = static_cast<size_t>(std::min<int64_t>(fileSize, 10));
    std::string head;
    if (headLen >= 3 && src.read(0, headLen, &head) &&
        head.size() >= 3 && looksLikeId3(reinterpret_cast<const uint8_t*>(head.data()),
                                         head.size())) {
      start = static_cast<int64_t>(id3TagBytesInFile(
          reinterpret_cast<const uint8_t*>(head.data()), head.size(), fileSize));
    }
  }
  const int64_t audioBytes = fileSize - start;
  if (audioBytes < 7) return false;

  const size_t probeLen = static_cast<size_t>(
      std::min<int64_t>(audioBytes, static_cast<int64_t>(kMaxMp3ProbeBytes)));
  std::string probe;
  if (!src.read(start, probeLen, &probe)) return false;
  const auto* p = reinterpret_cast<const uint8_t*>(probe.data());
  const size_t size = probe.size();

  // Locate the first frame (some streams have a few junk bytes before it).
  size_t frameStart = static_cast<size_t>(-1);
  int sampleRate = 0;
  int channels = 0;
  for (size_t i = 0; i + 7 <= size; ++i) {
    if (p[i] != 0xFF) continue;
    int frameBytes = 0;
    int rate = 0;
    int chans = 0;
    if (!parseAdtsFrameHeader(p + i, size - i, &rate, &chans, &frameBytes)) continue;
    frameStart = i;
    sampleRate = rate;
    channels = chans;
    break;
  }
  if (frameStart == static_cast<size_t>(-1)) return false;

  // Sample up to kMaxFramesSampled frames to get the average frame length; a
  // CBR stream's frames are all the same size, VBR's average is a fair estimate.
  size_t pos = frameStart;
  size_t frames = 0;
  uint64_t totalFrameBytes = 0;
  while (pos + 7 <= size && frames < kMaxFramesSampled) {
    int frameBytes = 0;
    if (!parseAdtsFrameHeader(p + pos, size - pos, nullptr, nullptr, &frameBytes)) break;
    if (frameBytes < 7 || static_cast<size_t>(frameBytes) > size - pos) {
      // The last frame of the probe may be cut off by the probe boundary.
      if (static_cast<int64_t>(frameBytes) > audioBytes - static_cast<int64_t>(pos)) break;
      totalFrameBytes += frameBytes;
      ++frames;
      break;
    }
    totalFrameBytes += frameBytes;
    ++frames;
    pos += frameBytes;
  }
  if (frames == 0 || totalFrameBytes == 0) return false;
  const double avgFrameBytes = static_cast<double>(totalFrameBytes) / frames;
  if (!(avgFrameBytes > 0.0)) return false;
  const double totalFrames = static_cast<double>(audioBytes) / avgFrameBytes;
  const double samplesPerFrame = 1024.0;  // AAC-LC; raw_data_blocks ignored
  out->audio.sampleRate = sampleRate;
  out->audio.channels = channels;
  if (sampleRate > 0) {
    out->audio.duration = totalFrames * samplesPerFrame / sampleRate;
    // Frame bytes -> bits/second at the frame rate.
    out->audio.bitrate =
        static_cast<int64_t>(std::llround(avgFrameBytes * 8.0 * sampleRate / samplesPerFrame));
  }
  return out->audio.duration > 0.0;
}

}  // namespace detail
}  // namespace meta
}  // namespace fp
