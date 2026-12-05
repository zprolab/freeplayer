/* FreePlayer portable core — BS.1770-4 integrated loudness (dynamic volume).
 *
 * Ported from the Swift shell:
 *   shell/Sources/Core/LoudnessMath.swift  (LoudnessMath + LoudnessMeter, 214 lines)
 *   shell/Sources/Core/Loudness.swift      (Loudness.measure, 182 lines)
 *
 * Why these numbers are load-bearing: the renderer turns a measurement into
 *   gain = targetLufs - measuredLufs
 * for every play, so a wrong K-weighting coefficient or a wrong gate changes the
 * volume of every track. The port therefore reproduces the Swift arithmetic in
 * the same order (same IEEE-754 operations, no reformulation, no fast-math);
 * see the per-line references in src/loudness/loudness.cpp and
 * src/loudness/loudness_analyzer.cpp.
 *
 * Two layers, mirroring Swift:
 *   - LoudnessMeter: pure DSP. Fed interleaved Float32 at the *source* sample
 *     rate (no resampling: the K-weighting coefficients are derived for the
 *     real rate), in arbitrary chunk sizes. This is the part whose numbers must
 *     match the Swift implementation bit for bit; it is fully unit-tested.
 *   - LoudnessAnalyzer: the policy half of Loudness.measure — read a PcmSource
 *     to the end (or the one-hour cap), decide whether the read was complete,
 *     and fail instead of reporting a partial measurement. Decoding itself is a
 *     host concern (AVFoundation / Media Foundation / JNI) and is behind
 *     PcmSource, so the core never links a platform audio stack.
 *   - loudness::analyzePending: the background sweep policy (Swift's
 *     LoudnessAnalyzer, Loudness.swift:110-181). It reads the pending rows and
 *     writes the measurements through Library, and decodes each file through
 *     the host's fp_decoder (core/src/loudness/host_decoder.cpp); the core
 *     still links no platform audio stack.
 */
#ifndef FP_LOUDNESS_HPP
#define FP_LOUDNESS_HPP

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include "fp/json.hpp"

namespace fp {

class Library;
namespace paths {
struct LibraryPolicy;
}

/* ------------------------------------------------------------------------- */
/* BS.1770-4 constants and pure filter maths (unit-testable without audio).   */
/* ------------------------------------------------------------------------- */

/* Offset in the loudness definition: a full-scale 1 kHz sine reads about
 * -3 LUFS, which is what the -18 LUFS target is calibrated against.
 * [LoudnessMath.swift:43-45] */
inline constexpr double kLoudnessOffset = -0.691;

/* Blocks are 400 ms with 100 ms hops (75 % overlap). [LoudnessMath.swift:113-114] */
inline constexpr double kBlockSeconds = 0.4;
inline constexpr double kHopSeconds = 0.1;

/* Gating: absolute gate at -70 LUFS, then relative to the absolute-gated mean
 * minus 10 LU. [LoudnessMath.swift:115-116] */
inline constexpr double kAbsoluteGateLufs = -70.0;
inline constexpr double kRelativeGateOffsetLu = -10.0;

/* Longest stretch of audio measured per file, in seconds. A longer file is
 * measured over its first hour, which is indistinguishable for music.
 * [Loudness.swift:29-30] */
inline constexpr double kMaxAnalysisSeconds = 3600.0;

/* One biquad in Direct Form II transposed, coefficients normalised by a0.
 * [LoudnessMath.swift:26-41]
 *
 * State (z1, z2) is private so copying a prototype filter yields a fresh
 * filter, exactly like Swift's `Array(repeating: filters.shelf, count:)`
 * copies the zeroed prototype. */
struct Biquad {
  double b0 = 1.0;
  double b1 = 0.0;
  double b2 = 0.0;
  double a1 = 0.0;
  double a2 = 0.0;

  Biquad() = default;
  Biquad(double b0v, double b1v, double b2v, double a1v, double a2v) noexcept
      : b0(b0v), b1(b1v), b2(b2v), a1(a1v), a2(a2v) {}

  /* Filter one sample. Same operation sequence as Swift:
   *   y  = b0*x + z1
   *   z1 = b1*x - a1*y + z2
   *   z2 = b2*x - a2*y
   * [LoudnessMath.swift:35-40]
   *
   * The products are bound to locals first so the add/subtract statements
   * contain no multiplication. Clang's default -ffp-contract=on only contracts
   * operations within one statement, so this keeps every operation as the
   * multiply-then-add the Swift source performs: no fma() fusion, no
   * reformulation, bit-identical accumulation. (A -ffast-math build would
   * break that, and would also change tan/pow/log10, so it is not supported.) */
  double process(double x) noexcept {
    const double bx = b0 * x;
    const double y = bx + z1_;
    const double b1x = b1 * x;
    const double a1y = a1 * y;
    z1_ = b1x - a1y + z2_;
    const double b2x = b2 * x;
    const double a2y = a2 * y;
    z2_ = b2x - a2y;
    return y;
  }

  void reset() noexcept {
    z1_ = 0.0;
    z2_ = 0.0;
  }

  double state1() const noexcept { return z1_; }
  double state2() const noexcept { return z2_; }

 private:
  double z1_ = 0.0;
  double z2_ = 0.0;
};

/* K-weighting filter pair for a sample rate: stage 1 is the high shelf
 * ("head effect"), stage 2 the RLB high-pass. The magic constants are the
 * analog prototype parameters from the standard; the bilinear transform is
 * applied at the real sample rate (44.1 kHz libraries must measure on the same
 * scale as 48 kHz ones). A non-finite or non-positive rate falls back to
 * 48 kHz. [LoudnessMath.swift:60-93] */
struct KWeighting {
  Biquad shelf;
  Biquad highPass;
};

KWeighting kWeightingFilters(double sampleRate) noexcept;

/* BS.1770 channel weights. Surround channels count 1.41 (+1.5 dB), the LFE is
 * excluded. Everything else (mono, stereo, quad) counts once per channel; an
 * unusual layout is measured as an unweighted average.
 * [LoudnessMath.swift:98-104] */
std::vector<double> channelWeights(int channelCount);

/* Loudness, in LUFS, of a weighted mean-square value `z`.
 * Zero energy is genuinely silent, so it returns -infinity (filtered out by
 * the absolute gate rather than special-cased by callers).
 * [LoudnessMath.swift:50-53] */
double loudnessFromMeanSquare(double meanSquare) noexcept;

/* ------------------------------------------------------------------------- */
/* Host-supplied PCM.                                                        */
/* ------------------------------------------------------------------------- */

/* Interleaved Float32 PCM at the source sample rate (native endian). The host
 * provides the implementation (AVFoundation on macOS, Media Foundation on
 * Windows, JNI on Android) — the core never decodes audio itself.
 *
 * Values are nominally in [-1, 1] but are not clamped: a decoder that returns
 * out-of-range floats is measured as-is, exactly like the Swift meter.
 *
 * This interface is the portable replacement for AVAssetReaderTrackOutput with
 * 32-bit float, non-interleaved=false, at the source rate: no resample (the
 * coefficients follow the real rate) and no dither. [Loudness.swift:53-65] */
class PcmSource {
 public:
  virtual ~PcmSource() = default;

  /* Format of the stream. `durationSeconds` may be set to 0, a negative
   * value, or NaN when the container does not declare a duration; the analyzer
   * then reads to end of stream instead of checking completeness.
   * Returns false when the format cannot be determined. */
  virtual bool info(uint32_t* sampleRate, uint16_t* channels,
                    double* durationSeconds) = 0;

  /* Fills up to `maxFrames` interleaved frames into `interleaved`.
   * Returns the number of frames written, 0 at end of stream, -1 on decode
   * error. Implementations must never write more than `maxFrames` frames.
   * [Loudness.swift:77-100] */
  virtual long read(float* interleaved, uint32_t maxFrames) = 0;
};

/* ------------------------------------------------------------------------- */
/* Streaming meter (pure DSP).                                               */
/* ------------------------------------------------------------------------- */

/* Streaming loudness meter: feed it PCM chunks, read the result at the end.
 *
 * Memory is O(number of 100 ms hops) — about 1.4 KB per minute of stereo audio
 * at 44.1 kHz — so a long track does not grow the app's footprint.
 * [LoudnessMath.swift:107-214]
 *
 * Chunks may be any length; a frame may straddle two calls. The arithmetic is
 * split at hop boundaries only, so any chunking of the same signal produces
 * bit-identical results. */
class LoudnessMeter {
 public:
  /* `channels` is clamped to at least 1; a zero `sampleRate` falls back to
   * 44.1 kHz (the meter default) and then derives the filters for that rate.
   * [LoudnessMath.swift:134-145] */
  explicit LoudnessMeter(uint32_t sampleRate, uint16_t channels);

  /* Feed `frames` interleaved frames. `interleaved` must hold at least
   * frames * channels() samples. */
  void feed(const float* interleaved, size_t frames);

  /* Integrated loudness in LUFS plus the linear sample peak, or false for a
   * stream with no block above the absolute gate (silence, or shorter than one
   * 400 ms block). `peakLinear` is always written when non-null (peak is known
   * even when the loudness is not); `lufs` is written only on success.
   * Does not mutate the meter, so it may be called repeatedly.
   * [LoudnessMath.swift:173-195] */
  bool finish(double* lufs, double* peakLinear) const;

  /* Discard all filter state, hop sums, block energies and the peak, leaving
   * the meter as freshly constructed. */
  void reset();

  uint32_t sampleRate() const noexcept { return sampleRate_; }
  size_t channelCount() const noexcept { return channelCount_; }
  /* Frames per 100 ms hop: round(rate * 0.1), at least 1. */
  size_t hopFrames() const noexcept { return hopFrames_; }
  /* Number of complete 400 ms blocks seen so far (gating input). */
  size_t blockCount() const noexcept { return blockEnergies_.size(); }
  /* Highest absolute raw (pre-weighting) sample value seen. Linear, not dB. */
  double peak() const noexcept { return peak_; }

 private:
  void completeHop();

  uint32_t sampleRate_ = 0;
  size_t channelCount_ = 1;
  size_t hopFrames_ = 1;
  size_t hopFramesRemaining_ = 1;
  std::vector<double> weights_;
  std::vector<Biquad> shelf_;
  std::vector<Biquad> highPass_;
  std::vector<double> hopSums_;
  /* The last up-to-four completed hops, each holding one energy sum per
   * channel. Four of them make one 400 ms block. */
  std::vector<std::vector<double>> recentHops_;
  std::vector<double> blockEnergies_;
  double peak_ = 0.0;
};

/* ------------------------------------------------------------------------- */
/* Whole-file analysis (decode loop policy).                                 */
/* ------------------------------------------------------------------------- */

/* Reads a whole source (capped at kMaxAnalysisSeconds) and produces the
 * integrated loudness plus the linear sample peak. Returns false when the
 * decoder failed, when the stream ended before the length its container
 * declared, when non-finite samples appeared, or when the result is not gated
 * (silence / shorter than one block). On false the output pointers are left
 * untouched and `error` (when non-null) receives a human-readable reason.
 * Ported from Loudness.measure, including its "never report a partial
 * measurement" rule: a failed read makes the track keep its tag and sets
 * loudness_failed in the DB. [Loudness.swift:34-108] */
class LoudnessAnalyzer {
 public:
  static bool measure(PcmSource& source, double* lufs, double* peakLinear,
                      std::string* error);
};

/* ------------------------------------------------------------------------- */
/* Background sweep (whole-library analysis policy).                         */
/* ------------------------------------------------------------------------- */

namespace loudness {

/* Hard cap on tracks measured per batch, independent of the host (the bridge
 * validates its own 1..10 range too). [FPBridge+Playback.swift:65-70] */
inline constexpr int64_t kMaxBatchTracks = 10;

/* One analyzePending() batch request: the portable replacement for the bridge's
 * `{limit, retryFailed, trackId}` options object
 * [FPBridge+Playback.swift:63-71, Loudness.swift:126-141]. */
struct AnalyzeOptions {
  /* Tracks to measure in this batch. Clamped into [1, kMaxBatchTracks]. */
  int64_t limit = 2;
  /* Explicit "Analyze now": clear the loudness_failed flags first so files a
   * decoder rejected before are tried again. */
  bool retryFailed = false;
  /* The track the user just started, measured before the id-ordered sweep so
   * the normalized level is audible on the first play. 0 (or negative) means
   * no priority row. */
  int64_t priorityTrackId = 0;
};

/* Measure up to `options.limit` pending tracks and return the fresh
 * loudnessStatus() counters (`total`, `measured`, `pending`, `failed`) plus:
 *   analyzed     number of rows that were measured and stored successfully;
 *   failedThisRun number of rows this batch marked failed (decode, path
 *                policy, or a write that lost a race with a closed DB);
 *   updated      [{id, loudness_lufs, loudness_peak}, ...] for the successes,
 *                in sweep order, so the renderer can patch its copies without
 *                refetching the library.
 *
 * Behaviour is the Swift analyzer's, including:
 *   - a batched sweep is serialized against other sweeps (the Swift serial
 *     queue), so two renderer loops cannot decode the same rows twice;
 *   - rows whose path no longer passes `policy.isPathInLibrary()` are marked
 *     failed instead of decoded (a tampered tracks.db row must not read an
 *     arbitrary file);
 *   - a failed measurement sets loudness_failed and is skipped until an
 *     explicit retryFailed batch.
 *
 * When the host has not installed a decoder, the counters are returned with
 * `analyzed: 0`, `updated: []` and `"error": "decoder not available"`; the
 * pending rows are left untouched so a later host that can decode still
 * measures them. The 3600 s analysis cap is enforced by LoudnessAnalyzer, not
 * by the decoder adapter. */
Json analyzePending(Library& library, const paths::LibraryPolicy& policy,
                    const AnalyzeOptions& options);

}  // namespace loudness

}  // namespace fp

#endif  // FP_LOUDNESS_HPP
