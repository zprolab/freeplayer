/* FreePlayer core — unit tests for the BS.1770-4 filter/gating maths.
 *
 * These lock the numbers the renderer depends on (gain = target - measured).
 * The reference values are the documented BS.1770-4 48 kHz coefficients and the
 * K-weighting response at 1 kHz, plus the XCTest channel-weight table from
 * shell/Tests/UnitTests/LoudnessTests.swift.
 */
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <complex>
#include <limits>
#include <string>
#include <vector>

#include "fp/loudness.hpp"
#include "test_util.hpp"

namespace {

constexpr double kPi = 3.14159265358979323846;

void checkNearImpl(const char* file, int line, double actual, double expected,
                   double tolerance, const char* what) {
  if (!(std::fabs(actual - expected) <= tolerance)) {
    ::fptest::failAt(file, line,
                     std::string(what) + ": expected " +
                         std::to_string(expected) + " +/- " +
                         std::to_string(tolerance) + ", got " +
                         std::to_string(actual));
  }
}

#define FP_CHECK_NEAR(actual, expected, tolerance, what) \
  checkNearImpl(__FILE__, __LINE__, (actual), (expected), (tolerance), (what))

/* Magnitude response of one biquad at `frequency`, in dB. Evaluated with the
 * z-transform directly so the test does not share code with the filter. */
double magnitudeDb(const fp::Biquad& biquad, double frequency, double sampleRate) {
  const double w = 2.0 * kPi * frequency / sampleRate;
  const std::complex<double> z1 = std::polar(1.0, -w);
  const std::complex<double> num = biquad.b0 + biquad.b1 * z1 + biquad.b2 * z1 * z1;
  const std::complex<double> den = 1.0 + biquad.a1 * z1 + biquad.a2 * z1 * z1;
  return 20.0 * std::log10(std::abs(num / den));
}

bool isNegativeInfinity(double value) {
  return std::isinf(value) && std::signbit(value);
}

}  // namespace

// MARK: - loudness definition

FP_TEST(math_loudness_offset_is_the_bs1770_calibration) {
  // [LoudnessMath.swift:45-53] z = 1 (a 0 dB mean square) reads -0.691 LUFS;
  // this is why a full-scale 1 kHz sine reads about -3 LUFS.
  FP_CHECK_NEAR(fp::loudnessFromMeanSquare(1.0), fp::kLoudnessOffset, 0.0,
                "loudness(1)");
  FP_CHECK_NEAR(fp::loudnessFromMeanSquare(0.01), -20.691, 1e-12,
             "loudness(0.01) is 10*log10 down");
  FP_CHECK_NEAR(fp::loudnessFromMeanSquare(10.0), 9.309, 1e-12,
             "loudness(10) is +10 LU");
}

FP_TEST(math_zero_energy_reads_minus_infinity) {
  // Zero energy is genuinely silent: the absolute gate filters it out, so the
  // helper returns -infinity instead of special-casing callers.
  FP_CHECK(isNegativeInfinity(fp::loudnessFromMeanSquare(0.0)));
  FP_CHECK(isNegativeInfinity(fp::loudnessFromMeanSquare(-1.0)));
  FP_CHECK(isNegativeInfinity(
      fp::loudnessFromMeanSquare(std::numeric_limits<double>::quiet_NaN())));
}

FP_TEST(math_gate_constants_match_the_standard) {
  // 400 ms blocks, 100 ms hops (75 % overlap); absolute gate -70 LUFS,
  // relative gate -10 LU; one hour analysis cap.
  // [LoudnessMath.swift:113-116, Loudness.swift:29-30]
  FP_CHECK_NEAR(fp::kBlockSeconds, 0.4, 0.0, "block seconds");
  FP_CHECK_NEAR(fp::kHopSeconds, 0.1, 0.0, "hop seconds");
  FP_CHECK_NEAR(fp::kAbsoluteGateLufs, -70.0, 0.0, "absolute gate");
  FP_CHECK_NEAR(fp::kRelativeGateOffsetLu, -10.0, 0.0, "relative gate offset");
  FP_CHECK_NEAR(fp::kMaxAnalysisSeconds, 3600.0, 0.0, "analysis cap");
  FP_CHECK_NEAR(fp::kLoudnessOffset, -0.691, 0.0, "loudness offset");
}

// MARK: - channel weights (ported from XCTest)

FP_TEST(math_channel_weights_follow_the_standard) {
  // [LoudnessTests.swift:117-122] exactly the Swift expectations.
  FP_CHECK(fp::channelWeights(1) == std::vector<double>({1.0}));
  FP_CHECK(fp::channelWeights(2) == std::vector<double>({1.0, 1.0}));
  FP_CHECK(fp::channelWeights(6) ==
           std::vector<double>({1.0, 1.0, 1.0, 0.0, 1.41, 1.41}));
  FP_CHECK(fp::channelWeights(8) == std::vector<double>(
                                      {1.0, 1.0, 1.0, 0.0, 1.41, 1.41, 1.41, 1.41}));
}

FP_TEST(math_unknown_layout_falls_back_to_unit_weights) {
  // [LoudnessTests.swift:124-127] plus the "at least one channel" clamp.
  FP_CHECK(fp::channelWeights(0) == std::vector<double>({1.0}));
  FP_CHECK(fp::channelWeights(-3) == std::vector<double>({1.0}));
  FP_CHECK(fp::channelWeights(3) == std::vector<double>({1.0, 1.0, 1.0}));
  FP_CHECK(fp::channelWeights(4) == std::vector<double>({1.0, 1.0, 1.0, 1.0}));
  FP_CHECK(fp::channelWeights(5) ==
           std::vector<double>({1.0, 1.0, 1.0, 1.0, 1.0}));
}

// MARK: - biquad arithmetic

FP_TEST(math_biquad_matches_transposed_direct_form_ii) {
  // The port uses Direct Form II transposed with private state
  // [LoudnessMath.swift:26-41]; compare it against the textbook difference
  // equation y[n] = b0x[n] + b1x[n-1] + b2x[n-2] - a1y[n-1] - a2y[n-2].
  const fp::KWeighting filters = fp::kWeightingFilters(48000.0);
  const fp::Biquad& prototype = filters.highPass;
  fp::Biquad biquad = prototype;  // copies coefficients, zero state

  double x1 = 0.0;
  double x2 = 0.0;
  double y1 = 0.0;
  double y2 = 0.0;
  uint32_t state = 0x12345678u;
  for (int n = 0; n < 20000; ++n) {
    state = state * 1664525u + 1013904223u;  // deterministic LCG noise
    const double noise = static_cast<double>(state) / 4294967296.0 - 0.5;
    const double x = 0.3 * std::sin(0.01 * static_cast<double>(n)) + 0.1 * noise;
    const double expected = prototype.b0 * x + prototype.b1 * x1 +
                            prototype.b2 * x2 - prototype.a1 * y1 -
                            prototype.a2 * y2;
    const double actual = biquad.process(x);
    FP_CHECK_NEAR(actual, expected, 1e-9, "transposed direct form II");
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = actual;
  }
}

FP_TEST(math_biquad_reset_restores_zero_state) {
  const fp::KWeighting filters = fp::kWeightingFilters(44100.0);
  fp::Biquad fresh = filters.shelf;
  std::vector<double> impulse;
  for (int n = 0; n < 64; ++n) impulse.push_back(fresh.process(n == 0 ? 1.0 : 0.0));

  fp::Biquad reused = filters.shelf;
  for (int n = 0; n < 500; ++n) reused.process(std::sin(0.1 * n));
  reused.reset();
  for (int n = 0; n < 64; ++n) {
    FP_CHECK_EQ(reused.process(n == 0 ? 1.0 : 0.0), impulse[static_cast<size_t>(n)]);
  }
}

// MARK: - K-weighting coefficients

FP_TEST(math_kweighting_coefficients_match_the_standard_48k) {
  // These are the published BS.1770-4 / ITU-R coefficients for 48 kHz, which
  // the Swift derivation reproduces from the analog prototype
  // [LoudnessMath.swift:60-93]. Values cross-checked with the reference
  // implementation (pyloudnorm gives the same table).
  const fp::KWeighting filters = fp::kWeightingFilters(48000.0);

  FP_CHECK_NEAR(filters.shelf.b0, 1.5351248595869702, 1e-15, "shelf b0");
  FP_CHECK_NEAR(filters.shelf.b1, -2.6916961894063807, 1e-15, "shelf b1");
  FP_CHECK_NEAR(filters.shelf.b2, 1.19839281085285, 1e-15, "shelf b2");
  FP_CHECK_NEAR(filters.shelf.a1, -1.6906592931824103, 1e-15, "shelf a1");
  FP_CHECK_NEAR(filters.shelf.a2, 0.7324807742158501, 1e-15, "shelf a2");

  FP_CHECK_NEAR(filters.highPass.b0, 0.9950299263000474, 1e-15, "high-pass b0");
  FP_CHECK_NEAR(filters.highPass.b1, -1.9900598526000948, 1e-15, "high-pass b1");
  FP_CHECK_NEAR(filters.highPass.b2, 0.9950299263000474, 1e-15, "high-pass b2");
  FP_CHECK_NEAR(filters.highPass.a1, -1.9900474548339797, 1e-15, "high-pass a1");
  FP_CHECK_NEAR(filters.highPass.a2, 0.9900722503662099, 1e-15, "high-pass a2");
}

FP_TEST(math_kweighting_coefficients_track_the_sample_rate) {
  // The coefficients are derived per rate, not hard-coded at 48 kHz: a 44.1 kHz
  // library must measure on the same scale as a 48 kHz one.
  const fp::KWeighting at48 = fp::kWeightingFilters(48000.0);
  const fp::KWeighting at441 = fp::kWeightingFilters(44100.0);
  const fp::KWeighting at96 = fp::kWeightingFilters(96000.0);
  FP_CHECK_NEAR(at441.shelf.b0, 1.5308412300503478, 1e-15, "44.1 kHz shelf b0");
  FP_CHECK(at441.shelf.b0 != at48.shelf.b0);
  FP_CHECK(at96.shelf.b0 != at48.shelf.b0);
  FP_CHECK(at96.highPass.a1 != at48.highPass.a1);

  // Non-finite / non-positive rates fall back to the 48 kHz prototype.
  // [LoudnessMath.swift:61]
  const fp::KWeighting fallbackZero = fp::kWeightingFilters(0.0);
  const fp::KWeighting fallbackNegative = fp::kWeightingFilters(-1.0);
  const fp::KWeighting fallbackNaN =
      fp::kWeightingFilters(std::numeric_limits<double>::quiet_NaN());
  FP_CHECK_EQ(fallbackZero.shelf.b0, at48.shelf.b0);
  FP_CHECK_EQ(fallbackNegative.shelf.a2, at48.shelf.a2);
  FP_CHECK_EQ(fallbackNaN.highPass.a1, at48.highPass.a1);
}

FP_TEST(math_kweighting_response_is_the_standard_curve) {
  // The standard curve: ~+0.65 dB around 1 kHz (shelf +0.667, RLB -0.013), a
  // 0 dB shelf at DC and a high-pass that removes DC entirely. These are the
  // values the -20 dBFS stereo sine calibration depends on.
  const fp::KWeighting filters = fp::kWeightingFilters(48000.0);
  FP_CHECK_NEAR(magnitudeDb(filters.shelf, 1000.0, 48000.0), 0.6669813035649573,
             1e-9, "shelf response at 1 kHz");
  FP_CHECK_NEAR(magnitudeDb(filters.highPass, 1000.0, 48000.0),
             -0.01255405373621705, 1e-9, "high-pass response at 1 kHz");
  FP_CHECK_NEAR(magnitudeDb(filters.shelf, 1000.0, 48000.0) +
                 magnitudeDb(filters.highPass, 1000.0, 48000.0),
             0.6544272498287389, 1e-9, "total K-weighting at 1 kHz");

  // DC and Nyquist gains derived from the coefficients at z = +/-1.
  FP_CHECK_NEAR((filters.shelf.b0 + filters.shelf.b1 + filters.shelf.b2) /
                 (1.0 + filters.shelf.a1 + filters.shelf.a2),
             1.0, 1e-12, "shelf DC gain");
  FP_CHECK_NEAR((filters.highPass.b0 + filters.highPass.b1 + filters.highPass.b2) /
                 (1.0 + filters.highPass.a1 + filters.highPass.a2),
             0.0, 1e-15, "high-pass DC gain");
}

FP_TEST(math_high_pass_rejects_dc) {
  // A DC offset is not loudness: after the RLB high-pass it must decay to
  // nothing, otherwise a silent file with a DC offset would measure as audio.
  fp::Biquad highPass = fp::kWeightingFilters(48000.0).highPass;
  double last = 0.0;
  double maxAfterSettling = 0.0;
  for (int n = 0; n < 48000 * 10; ++n) {
    last = std::fabs(highPass.process(1.0));
    if (n > 48000) maxAfterSettling = std::max(maxAfterSettling, last);
  }
  FP_CHECK(maxAfterSettling < 1e-3);
  FP_CHECK(last < 1e-6);
}
