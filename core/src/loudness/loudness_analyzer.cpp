/* FreePlayer portable core — whole-file loudness analysis policy.
 *
 * Ported from shell/Sources/Core/Loudness.swift (Loudness.measure). The decode
 * loop itself is a host concern behind fp::PcmSource; this file owns the part
 * that must behave identically on every platform: the one-hour cap, and the
 * rule that a partial or garbled read must surface as failure instead of being
 * stored as the track's loudness.
 */
#include "fp/loudness.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace fp {

namespace {

/* Frames requested per source.read() call. Large enough to amortise host call
 * overhead over an hour of audio, small enough that the temporary buffer stays
 * modest (a few hundred KB for 8 channels). Chunk size never affects the
 * measured value: LoudnessMeter splits at hop boundaries. */
constexpr uint64_t kReadFramesPerCall = 4096;

/* Container duration metadata routinely leads the last decoded frame by the
 * encoder delay/padding (tens of milliseconds). A shortfall within this window
 * is treated as a clean end of stream; anything larger is a truncated read.
 * The Swift reader got the same effect from AVAssetReader's status: a decoder
 * that stops early reports .failed and measure() returns nil.
 * [Loudness.swift:102-106] */
constexpr double kDurationToleranceSeconds = 0.1;

/* Sanity bound on the declared channel count. The analyzer allocates a chunk
 * buffer of frames * channels floats, so an absurd host value would otherwise
 * be an allocation attack; every real layout (BS.1770, WAV, Film) is far below
 * this. */
constexpr uint16_t kMaxAnalysisChannels = 256;

std::string framesMessage(uint64_t read, uint64_t expected) {
  return std::to_string(read) + " of " + std::to_string(expected) + " frames";
}

}  // namespace

bool LoudnessAnalyzer::measure(PcmSource& source, double* lufs,
                               double* peakLinear, std::string* error) {
  if (error != nullptr) error->clear();
  auto fail = [error](std::string message) {
    if (error != nullptr) *error = std::move(message);
    return false;
  };

  // --- format -------------------------------------------------------------
  // [Loudness.swift:39-51] The Swift side asked AVFoundation for the track's
  // stream description and refused to measure when it was unusable.
  uint32_t sampleRate = 0;
  uint16_t channels = 0;
  double durationSeconds = 0.0;
  if (!source.info(&sampleRate, &channels, &durationSeconds)) {
    return fail("loudness: source info unavailable");
  }
  if (sampleRate == 0) return fail("loudness: source reported a zero sample rate");
  if (channels == 0) return fail("loudness: source reported zero channels");
  if (channels > kMaxAnalysisChannels) {
    return fail("loudness: source reported an implausible channel count (" +
                std::to_string(channels) + ")");
  }

  const double rate = static_cast<double>(sampleRate);

  // --- how much to read ---------------------------------------------------
  // [Loudness.swift:67-72] One hour per file; a longer file is measured over
  // its first hour. The cap is expressed in frames at the source rate, the
  // same truncation AVFoundation applied via CMTimeRange.
  const double capFramesDouble = std::round(kMaxAnalysisSeconds * rate);
  uint64_t limitFrames = capFramesDouble > 0.0
                             ? static_cast<uint64_t>(capFramesDouble)
                             : 1;

  // A duration of 0 / negative / NaN means "container does not say"; read to
  // end of stream and rely on the one-hour cap. Otherwise the declared length
  // decides how much to read *and* whether the read was complete.
  const bool durationKnown = std::isfinite(durationSeconds) &&
                             durationSeconds > 0.0;
  if (durationKnown) {
    const double declaredDouble = std::round(durationSeconds * rate);
    if (declaredDouble < 1.0) {
      return fail("loudness: stream duration is shorter than one frame");
    }
    // Clamp before casting: a bogus huge duration must not overflow uint64.
    if (declaredDouble < static_cast<double>(limitFrames)) {
      limitFrames = static_cast<uint64_t>(declaredDouble);
    }
  }

  // --- decode loop --------------------------------------------------------
  const size_t channelsSize = static_cast<size_t>(channels);
  const size_t bufferFrames = static_cast<size_t>(
      std::min<uint64_t>(limitFrames, kReadFramesPerCall));
  std::vector<float> buffer(bufferFrames * channelsSize);

  LoudnessMeter meter(sampleRate, channels);
  uint64_t framesRead = 0;
  while (framesRead < limitFrames) {
    const uint64_t want =
        std::min<uint64_t>(kReadFramesPerCall, limitFrames - framesRead);
    const long got = source.read(buffer.data(), static_cast<uint32_t>(want));
    if (got < 0) return fail("loudness: decoder failed");  // [..:105]
    if (got == 0) break;                                   // end of stream
    if (static_cast<uint64_t>(got) > want) {
      // A host that writes past the requested frame count has already
      // corrupted the buffer; never trust the returned geometry further.
      return fail("loudness: decoder overran the read buffer");
    }

    // Garbled output: NaN/inf samples would poison every hop they touch and
    // could leave a plausible-looking measurement built from the other blocks.
    // The Swift code only failed via AVAssetReader status; the portable core
    // cannot see decoder status bits, so non-finite samples are rejected here.
    const size_t sampleCount = static_cast<size_t>(got) * channelsSize;
    for (size_t i = 0; i < sampleCount; ++i) {
      if (!std::isfinite(buffer[i])) {
        return fail("loudness: decoder produced non-finite samples");
      }
    }

    meter.feed(buffer.data(), static_cast<size_t>(got));
    framesRead += static_cast<uint64_t>(got);
  }

  // --- completeness -------------------------------------------------------
  // [Loudness.swift:102-106] "A failed read means the bytes we measured are not
  // the whole track. Reporting a partial measurement would make the track play
  // at the wrong level, so fail instead." Reaching the cap is not a shortfall;
  // stopping early against a declared duration is.
  if (durationKnown && framesRead < limitFrames) {
    const uint64_t shortfall = limitFrames - framesRead;
    const double toleranceDouble =
        std::round(kDurationToleranceSeconds * rate);
    const uint64_t tolerance = toleranceDouble > 0.0
                                   ? static_cast<uint64_t>(toleranceDouble)
                                   : 1;
    if (shortfall > tolerance) {
      return fail("loudness: source ended early (read " +
                  framesMessage(framesRead, limitFrames) + ")");
    }
  }

  // --- gated measurement --------------------------------------------------
  double measured = 0.0;
  double peak = 0.0;
  if (!meter.finish(&measured, &peak)) {
    return fail(
        "loudness: no block above the absolute gate (silent or shorter than "
        "one 400 ms block)");
  }

  // Only a complete, gated measurement is published; on every failure above the
  // output pointers are untouched so a caller cannot store a partial value.
  if (lufs != nullptr) *lufs = measured;
  if (peakLinear != nullptr) *peakLinear = peak;
  return true;
}

}  // namespace fp
