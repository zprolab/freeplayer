/* FreePlayer portable core — BS.1770-4 K-weighting, gating and the streaming
 * meter. Ported from shell/Sources/Core/LoudnessMath.swift.
 *
 * Every formula below is the Swift formula, in the same operation order. The
 * line references are to the Swift source; the numbers are load-bearing because
 * the renderer computes gain = target - measured for every play.
 */
#include "fp/loudness.hpp"

#include <algorithm>
#include <cmath>
#include <limits>

namespace fp {

namespace {

/* pi as a double literal (identical to Swift's Double.pi). */
constexpr double kPi = 3.14159265358979323846;

/* [LoudnessMath.swift:61] A non-finite or non-positive rate falls back to
 * 48 kHz so coefficient derivation can never produce NaN. */
double sanitizedFilterRate(double sampleRate) noexcept {
  return (std::isfinite(sampleRate) && sampleRate > 0.0) ? sampleRate : 48000.0;
}

}  // namespace

double loudnessFromMeanSquare(double meanSquare) noexcept {
  // [LoudnessMath.swift:50-53] `guard z > 0 else { return -.infinity }`: zero
  // (and NaN) energy is genuinely silent and is filtered out by the absolute
  // gate rather than special-cased by callers.
  if (!(meanSquare > 0.0)) return -std::numeric_limits<double>::infinity();
  // Bind the product first: clang's default -ffp-contract=on would otherwise
  // fuse `offset + 10*log10(z)` into fma(), which changes the last bit versus
  // the Swift expression's multiply-then-add (verified by differential testing
  // against an independent double-precision reference).
  const double scaled = 10.0 * std::log10(meanSquare);
  return kLoudnessOffset + scaled;
}

KWeighting kWeightingFilters(double sampleRate) noexcept {
  const double fs = sanitizedFilterRate(sampleRate);

  /* Stage 1 — high shelf ("head effect"). The analog prototype parameters are
   * fixed by BS.1770-4; only the bilinear transform is evaluated at `fs`, which
   * is why a 44.1 kHz library measures on the same scale as a 48 kHz one.
   * [LoudnessMath.swift:63-77]
   *
   * Products are bound to locals before they enter an addition: clang contracts
   * `a + b*b` into fma() even at -O0 (its default -ffp-contract=on), which
   * would make the derived coefficients differ from the Swift expression by one
   * ULP. Keeping every multiply separate reproduces the source's
   * multiply-then-add order. */
  const double shelfF0 = 1681.974450955533;
  const double shelfGain = 3.999843853973347;
  const double shelfQ = 0.7071752369554196;
  const double kShelf = std::tan(kPi * shelfF0 / fs);
  const double vh = std::pow(10.0, shelfGain / 20.0);
  /* vb is the "boost" the shelf applies midway (vh^0.5 would be the geometric
   * mean); the exact exponent is part of the standard's design table. */
  const double vb = std::pow(vh, 0.4996667741545416);
  const double kShelfSquared = kShelf * kShelf;
  const double kShelfOverQ = kShelf / shelfQ;
  const double vbKShelfOverQ = vb * kShelf / shelfQ;
  const double shelfA0 = 1.0 + kShelfOverQ + kShelfSquared;

  KWeighting filters;
  filters.shelf = Biquad((vh + vbKShelfOverQ + kShelfSquared) / shelfA0,
                         2.0 * (kShelfSquared - vh) / shelfA0,
                         (vh - vbKShelfOverQ + kShelfSquared) / shelfA0,
                         2.0 * (kShelfSquared - 1.0) / shelfA0,
                         (1.0 - kShelfOverQ + kShelfSquared) / shelfA0);

  /* Stage 2 — RLB high-pass (removes the very low end the shelf would
   * otherwise boost). [LoudnessMath.swift:79-90] */
  const double highPassF0 = 38.13547087602444;
  const double highPassQ = 0.5003270373238773;
  const double kHighPass = std::tan(kPi * highPassF0 / fs);
  const double kHighPassSquared = kHighPass * kHighPass;
  const double kHighPassOverQ = kHighPass / highPassQ;
  const double highPassA0 = 1.0 + kHighPassOverQ + kHighPassSquared;

  filters.highPass =
      Biquad(1.0 / highPassA0, -2.0 / highPassA0, 1.0 / highPassA0,
             2.0 * (kHighPassSquared - 1.0) / highPassA0,
             (1.0 - kHighPassOverQ + kHighPassSquared) / highPassA0);

  return filters;
}

std::vector<double> channelWeights(int channelCount) {
  // [LoudnessMath.swift:98-104] BS.1770 weights: surround channels 1.41
  // (+1.5 dB) and the LFE (index 3) excluded. Any other layout — mono, stereo,
  // quad, or something exotic — is measured as an unweighted average, with the
  // channel count clamped to at least one.
  switch (channelCount) {
    case 6:
      return {1.0, 1.0, 1.0, 0.0, 1.41, 1.41};
    case 8:
      return {1.0, 1.0, 1.0, 0.0, 1.41, 1.41, 1.41, 1.41};
    default:
      return std::vector<double>(
          static_cast<size_t>(channelCount > 1 ? channelCount : 1), 1.0);
  }
}

// --- LoudnessMeter ---------------------------------------------------------

LoudnessMeter::LoudnessMeter(uint32_t sampleRate, uint16_t channels) {
  // [LoudnessMath.swift:135-138] channel count clamped to >= 1; a missing rate
  // falls back to 44.1 kHz *before* deriving coefficients, so the filters are
  // always built for the rate actually used for hops.
  const size_t channelCount = channels == 0 ? 1 : static_cast<size_t>(channels);
  const double rate =
      sampleRate > 0 ? static_cast<double>(sampleRate) : 44100.0;

  const KWeighting filters = kWeightingFilters(rate);

  sampleRate_ = sampleRate > 0 ? sampleRate : 44100;
  channelCount_ = channelCount;
  // [LoudnessMath.swift:139] hopFrames = max(1, Int((rate * 0.1).rounded()));
  // std::lround rounds halfway away from zero, like Swift's .rounded().
  const long hop = std::lround(rate * kHopSeconds);
  hopFrames_ = static_cast<size_t>(std::max(1L, hop));
  hopFramesRemaining_ = hopFrames_;
  weights_ = channelWeights(static_cast<int>(channelCount_));
  // [LoudnessMath.swift:142-144] one independent filter pair per channel, all
  // starting from zero state (the prototype's state is never shared).
  shelf_.assign(channelCount_, filters.shelf);
  highPass_.assign(channelCount_, filters.highPass);
  hopSums_.assign(channelCount_, 0.0);
}

void LoudnessMeter::feed(const float* interleaved, size_t frames) {
  if (interleaved == nullptr || frames == 0) return;  // [..:150] guard

  /* [LoudnessMath.swift:151-171] Split the input at hop boundaries only. This
   * is what makes any chunking of the same signal produce bit-identical
   * results: the inner loop below runs over exactly the same samples in the
   * same order regardless of how the host sliced them. */
  size_t frame = 0;
  while (frame < frames) {
    const size_t chunk = std::min(hopFramesRemaining_, frames - frame);
    for (size_t f = 0; f < chunk; ++f) {
      const size_t base = (frame + f) * channelCount_;
      for (size_t c = 0; c < channelCount_; ++c) {
        const double raw = static_cast<double>(interleaved[base + c]);
        /* Peak is tracked on the *raw* sample, before K-weighting, and is
         * linear (not dB): the renderer uses it for peak limiting. */
        const double magnitude = std::fabs(raw);
        if (magnitude > peak_) peak_ = magnitude;
        const double weighted = highPass_[c].process(shelf_[c].process(raw));
        // Bound product then accumulate: prevents the compiler from fusing the
        // square-and-add into fma(), keeping the port on the Swift operation
        // order (see loudnessFromMeanSquare above).
        const double hopEnergy = weighted * weighted;
        hopSums_[c] += hopEnergy;
      }
    }
    frame += chunk;
    hopFramesRemaining_ -= chunk;
    if (hopFramesRemaining_ == 0) {
      completeHop();
      hopFramesRemaining_ = hopFrames_;
    }
  }
}

void LoudnessMeter::completeHop() {
  // [LoudnessMath.swift:199-213]
  recentHops_.push_back(hopSums_);
  if (recentHops_.size() > 4) recentHops_.erase(recentHops_.begin());
  hopSums_.assign(channelCount_, 0.0);

  if (recentHops_.size() != 4) return;  // need a full 400 ms block

  double weightedEnergy = 0.0;
  const double framesInBlock = static_cast<double>(4 * hopFrames_);
  for (size_t c = 0; c < channelCount_; ++c) {
    double channelSum = 0.0;
    for (const std::vector<double>& hop : recentHops_) channelSum += hop[c];
    /* Multiply before dividing: `weights[c] * channelSum / framesInBlock` is
     * (w * sum) / frames in both Swift and C++, and the gating below is
     * sensitive to the last bits at the -70 LUFS boundary. The product is bound
     * first so no multiply can be fused into the accumulation. */
    const double channelEnergy = weights_[c] * channelSum / framesInBlock;
    weightedEnergy += channelEnergy;
  }
  blockEnergies_.push_back(weightedEnergy);
}

bool LoudnessMeter::finish(double* lufs, double* peakLinear) const {
  // Peak is unknown only before any audio; it is always valid here.
  if (peakLinear != nullptr) *peakLinear = peak_;

  // [LoudnessMath.swift:173-195] Stage 1: absolute gate at -70 LUFS.
  double absoluteSum = 0.0;
  size_t absoluteCount = 0;
  for (const double energy : blockEnergies_) {
    if (loudnessFromMeanSquare(energy) > kAbsoluteGateLufs) {
      absoluteSum += energy;
      ++absoluteCount;
    }
  }
  if (absoluteCount == 0) return false;  // silence / shorter than one block

  const double absoluteMean = absoluteSum / static_cast<double>(absoluteCount);
  const double relativeGate =
      loudnessFromMeanSquare(absoluteMean) + kRelativeGateOffsetLu;

  // Stage 2: absolute gate AND relative gate (mean of the absolute-gated
  // blocks minus 10 LU). A quiet tail is dropped instead of dragging the
  // integrated value down.
  double gatedSum = 0.0;
  size_t gatedCount = 0;
  for (const double energy : blockEnergies_) {
    const double level = loudnessFromMeanSquare(energy);
    if (level > kAbsoluteGateLufs && level > relativeGate) {
      gatedSum += energy;
      ++gatedCount;
    }
  }
  if (gatedCount == 0) return false;

  if (lufs != nullptr) {
    *lufs = loudnessFromMeanSquare(gatedSum / static_cast<double>(gatedCount));
  }
  return true;
}

void LoudnessMeter::reset() {
  for (Biquad& filter : shelf_) filter.reset();
  for (Biquad& filter : highPass_) filter.reset();
  hopSums_.assign(channelCount_, 0.0);
  recentHops_.clear();
  blockEnergies_.clear();
  hopFramesRemaining_ = hopFrames_;
  peak_ = 0.0;
}

}  // namespace fp
