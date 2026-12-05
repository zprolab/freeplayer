/* FreePlayer core — unit tests for the streaming BS.1770-4 meter.
 *
 * Every vector from shell/Tests/UnitTests/LoudnessTests.swift is ported here
 * (comments name the XCTest case), because the renderer computes
 * gain = target - measured and a wrong number changes playback volume. On top
 * of the XCTest vectors: chunking invariance (bit-identical regardless of how
 * the host slices the PCM), the channel-weight table beyond stereo, pre-filter
 * peak tracking, reset/reuse, and a long-form 1 kHz sine checked against the
 * analytic K-weighting response instead of another implementation.
 */
#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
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

/* Same generator as the XCTest helper [LoudnessTests.swift:15-27]:
 * amplitude = sqrt(2) * 10^(rmsDb/20), value replicated to every channel. */
std::vector<float> sine(double sampleRate, double frequency, double rmsDb,
                        double seconds, int channels) {
  const double amplitude = std::sqrt(2.0) * std::pow(10.0, rmsDb / 20.0);
  const size_t frames = static_cast<size_t>(sampleRate * seconds);  // Int(rate*secs)
  const size_t channelCount = static_cast<size_t>(channels);
  std::vector<float> samples(frames * channelCount, 0.0f);
  for (size_t frame = 0; frame < frames; ++frame) {
    const float value = static_cast<float>(
        amplitude * std::sin(2.0 * kPi * frequency *
                             static_cast<double>(frame) / sampleRate));
    for (size_t channel = 0; channel < channelCount; ++channel) {
      samples[frame * channelCount + channel] = value;
    }
  }
  return samples;
}

/* The same tone written only to `active` channels (surround/LFE layout tests). */
std::vector<float> sineInChannels(double sampleRate, double frequency,
                                  double rmsDb, double seconds, int channels,
                                  const std::vector<int>& active) {
  const double amplitude = std::sqrt(2.0) * std::pow(10.0, rmsDb / 20.0);
  const size_t frames = static_cast<size_t>(sampleRate * seconds);
  const size_t channelCount = static_cast<size_t>(channels);
  std::vector<float> samples(frames * channelCount, 0.0f);
  for (size_t frame = 0; frame < frames; ++frame) {
    const float value = static_cast<float>(
        amplitude * std::sin(2.0 * kPi * frequency *
                             static_cast<double>(frame) / sampleRate));
    for (const int channel : active) {
      samples[frame * channelCount + static_cast<size_t>(channel)] = value;
    }
  }
  return samples;
}

struct Result {
  bool measured = false;
  double lufs = 0.0;
  double peak = 0.0;
};

Result measure(const std::vector<float>& interleaved, int channels,
               uint32_t sampleRate) {
  fp::LoudnessMeter meter(sampleRate, static_cast<uint16_t>(channels));
  meter.feed(interleaved.data(),
             interleaved.size() / static_cast<size_t>(channels));
  Result result;
  double lufs = 0.0;
  result.measured = meter.finish(&lufs, &result.peak);
  result.lufs = lufs;
  return result;
}

/* Feed a buffer in a repeating, deliberately awkward chunk-size cycle. */
Result measureInChunks(const std::vector<float>& interleaved, int channels,
                       uint32_t sampleRate,
                       const std::vector<size_t>& chunkFrames) {
  const size_t channelCount = static_cast<size_t>(channels);
  const size_t frames = interleaved.size() / channelCount;
  fp::LoudnessMeter meter(sampleRate, static_cast<uint16_t>(channels));
  size_t offset = 0;
  size_t index = 0;
  while (offset < frames) {
    const size_t chunk = std::min(chunkFrames[index % chunkFrames.size()],
                                  frames - offset);
    meter.feed(interleaved.data() + offset * channelCount, chunk);
    offset += chunk;
    ++index;
  }
  Result result;
  double lufs = 0.0;
  result.measured = meter.finish(&lufs, &result.peak);
  result.lufs = lufs;
  return result;
}

}  // namespace

// MARK: - calibration (ported XCTest vectors)

FP_TEST(meter_stereo_sine_matches_reference_loudness) {
  // [LoudnessTests.swift:40-47] a stereo 1 kHz sine at -20 dBFS RMS per channel
  // reads -17.02 LUFS (the two channel energies add: -20 + 3.01) and its
  // pre-filter peak is sqrt(2) * 0.1. Locks the channel sum, the per-rate
  // coefficient derivation and the -0.691 offset in one test.
  const auto samples = sine(48000, 1000, -20, 5, 2);
  const Result result = measure(samples, 2, 48000);
  FP_CHECK(result.measured);
  FP_CHECK_NEAR(result.lufs, -17.02, 0.1, "stereo 1 kHz -20 dBFS");
  FP_CHECK_NEAR(result.peak, std::sqrt(2.0) * 0.1, 0.001, "stereo peak");
}

FP_TEST(meter_mono_sine_matches_reference_loudness) {
  // [LoudnessTests.swift:49-54]
  const auto samples = sine(48000, 1000, -23, 5, 1);
  const Result result = measure(samples, 1, 48000);
  FP_CHECK(result.measured);
  FP_CHECK_NEAR(result.lufs, -23.03, 0.1, "mono 1 kHz -23 dBFS");
}

FP_TEST(meter_sample_rate_does_not_change_the_reading) {
  // [LoudnessTests.swift:56-65] 44.1 kHz and 96 kHz versions of the same tone
  // must agree: the coefficients follow the real rate.
  for (const double rate : {44100.0, 96000.0}) {
    const auto samples = sine(rate, 1000, -20, 3, 2);
    const Result result = measure(samples, 2, static_cast<uint32_t>(rate));
    FP_CHECK(result.measured);
    FP_CHECK_NEAR(result.lufs, -17.02, 0.15, "1 kHz -20 dBFS at another rate");
  }
}

FP_TEST(meter_silence_has_no_measurement) {
  // [LoudnessTests.swift:67-72] silence must not produce a loudness value and
  // must leave the peak at zero. The output pointer is not written on failure.
  std::vector<float> samples(44100 * 2 * 3, 0.0f);
  fp::LoudnessMeter meter(44100, 2);
  meter.feed(samples.data(), 44100 * 3);
  double lufs = 12345.0;
  double peak = -1.0;
  FP_CHECK(!meter.finish(&lufs, &peak));
  FP_CHECK_EQ(lufs, 12345.0);
  FP_CHECK_EQ(peak, 0.0);
}

FP_TEST(meter_stream_shorter_than_one_block_has_no_measurement) {
  // [LoudnessTests.swift:74-79] 0.3 s is 3 hops: never a 400 ms block, so no
  // loudness. The sample peak is still known and must be reported.
  const auto samples = sine(48000, 1000, -20, 0.3, 2);
  const Result result = measure(samples, 2, 48000);
  FP_CHECK(!result.measured);
  FP_CHECK_NEAR(result.peak, std::sqrt(2.0) * 0.1, 0.001,
                "short-input peak is still tracked");
}

FP_TEST(meter_empty_stream_has_no_measurement) {
  fp::LoudnessMeter meter(48000, 2);
  double lufs = 1.0;
  double peak = 1.0;
  FP_CHECK(!meter.finish(&lufs, &peak));
  FP_CHECK_EQ(lufs, 1.0);
  FP_CHECK_EQ(peak, 0.0);
}

FP_TEST(meter_single_block_is_measured) {
  // Exactly 400 ms produces one block, and one block is enough to gate.
  const auto samples = sine(48000, 1000, -20, 0.4, 2);
  fp::LoudnessMeter meter(48000, 2);
  meter.feed(samples.data(), samples.size() / 2);
  FP_CHECK_EQ(meter.blockCount(), 1u);
  double lufs = 0.0;
  double peak = 0.0;
  FP_CHECK(meter.finish(&lufs, &peak));
  FP_CHECK_NEAR(lufs, -17.026572504105033, 0.01, "single block");
}

FP_TEST(meter_just_under_one_block_has_no_measurement) {
  const auto samples = sine(48000, 1000, -20, 0.39, 2);
  const Result result = measure(samples, 2, 48000);
  FP_CHECK(!result.measured);
}

FP_TEST(meter_block_count_matches_the_hop_geometry) {
  // 400 ms blocks every 100 ms: N hops yield N-3 blocks once N >= 4.
  struct Case {
    double seconds;
    size_t expectedBlocks;
  };
  const Case cases[] = {{0.39, 0}, {0.4, 1}, {1.0, 7}, {5.0, 47}};
  for (const Case& c : cases) {
    const auto samples = sine(48000, 1000, -20, c.seconds, 2);
    fp::LoudnessMeter meter(48000, 2);
    meter.feed(samples.data(), samples.size() / 2);
    FP_CHECK_EQ(meter.hopFrames(), 4800u);
    FP_CHECK_EQ(meter.blockCount(), c.expectedBlocks);
  }
}

// MARK: - chunking invariance

FP_TEST(meter_chunked_delivery_matches_one_shot) {
  // [LoudnessTests.swift:83-102] 1001-frame chunks, so a frame straddles the
  // boundary between calls. The port must be bit-identical, not merely close.
  const auto samples = sine(48000, 440, -18, 3, 2);
  const Result whole = measure(samples, 2, 48000);
  FP_CHECK(whole.measured);
  const Result chunked = measureInChunks(samples, 2, 48000, {1001});
  FP_CHECK(chunked.measured);
  FP_CHECK_EQ(chunked.lufs, whole.lufs);
  FP_CHECK_EQ(chunked.peak, whole.peak);
}

FP_TEST(meter_irregular_chunks_match_one_shot) {
  const auto samples = sine(48000, 440, -18, 2, 2);
  const Result whole = measure(samples, 2, 48000);
  const Result chunked =
      measureInChunks(samples, 2, 48000, {1, 2, 3, 5, 7, 11, 97, 333, 1001, 4093});
  FP_CHECK_EQ(chunked.lufs, whole.lufs);
  FP_CHECK_EQ(chunked.peak, whole.peak);
}

FP_TEST(meter_single_frame_chunks_match_one_shot) {
  // The pathological host: one frame per call, which crosses no hop boundary
  // mid-frame but exercises the carry logic on every sample.
  const auto samples = sine(48000, 1000, -12, 0.5, 2);
  const Result whole = measure(samples, 2, 48000);
  const Result chunked = measureInChunks(samples, 2, 48000, {1});
  FP_CHECK_EQ(chunked.lufs, whole.lufs);
  FP_CHECK_EQ(chunked.peak, whole.peak);
}

// MARK: - gating

FP_TEST(meter_relative_gate_ignores_a_quiet_tail) {
  // [LoudnessTests.swift:104-113] 10 s at -10 dBFS then 20 s at -75 dBFS: the
  // result stays with the loud section instead of being dragged down.
  const auto loud = sine(48000, 1000, -10, 10, 2);
  const auto quiet = sine(48000, 1000, -75, 20, 2);
  std::vector<float> samples = loud;
  samples.insert(samples.end(), quiet.begin(), quiet.end());
  const Result result = measure(samples, 2, 48000);
  FP_CHECK(result.measured);
  FP_CHECK_NEAR(result.lufs, -7.09, 0.1, "quiet tail gated out");
}

FP_TEST(meter_absolute_gate_rejects_quiet_programme) {
  // -75 dBFS RMS mono K-weights to about -74.3 LUFS: every block is below the
  // -70 LUFS absolute gate, so the track is "not measured" (the DB marks it
  // failed rather than applying a huge gain).
  FP_CHECK(!measure(sine(48000, 1000, -75, 3, 1), 1, 48000).measured);
  // -60 dBFS is above the gate and measures as its own level.
  const Result above = measure(sine(48000, 1000, -60, 3, 1), 1, 48000);
  FP_CHECK(above.measured);
  FP_CHECK_NEAR(above.lufs, -60.036583850194084, 0.01, "mono -60 dBFS");
}

// MARK: - channel weights beyond stereo (ported XCTest table behaviour)

FP_TEST(meter_stereo_sums_channel_energies) {
  // +3.01 dB when the same tone is present in both channels.
  const Result mono = measure(sine(48000, 1000, -20, 5, 1), 1, 48000);
  const Result stereo = measure(sine(48000, 1000, -20, 5, 2), 2, 48000);
  FP_CHECK(mono.measured);
  FP_CHECK(stereo.measured);
  FP_CHECK_NEAR(stereo.lufs - mono.lufs, 10.0 * std::log10(2.0), 1e-9,
                "stereo channel sum");
}

FP_TEST(meter_six_channel_left_right_match_stereo) {
  // A 6-channel stream whose C/LFE/surrounds are silent must read exactly like
  // the stereo stream: L/R keep weight 1, the silent channels contribute
  // nothing (the LFE term is multiplied by its zero weight).
  const Result stereo = measure(sine(48000, 1000, -20, 5, 2), 2, 48000);
  const Result sixChannel =
      measure(sineInChannels(48000, 1000, -20, 5, 6, {0, 1}), 6, 48000);
  FP_CHECK(sixChannel.measured);
  FP_CHECK_EQ(sixChannel.lufs, stereo.lufs);
  FP_CHECK_EQ(sixChannel.peak, stereo.peak);
}

FP_TEST(meter_six_channel_centre_counts_once) {
  // Centre (index 2) is a normal full-weight channel in the 6-channel table.
  const Result mono = measure(sine(48000, 1000, -20, 5, 1), 1, 48000);
  const Result centreOnly =
      measure(sineInChannels(48000, 1000, -20, 5, 6, {2}), 6, 48000);
  FP_CHECK(centreOnly.measured);
  FP_CHECK_EQ(centreOnly.lufs, mono.lufs);
}

FP_TEST(meter_surround_channels_are_weighted_1_41) {
  // Weight 1.41 (+1.5 dB) for the surround channels of 6- and 8-channel
  // layouts. A tone isolated in one surround channel must read exactly
  // 10*log10(1.41) above the same tone in a mono stream.
  const double expectedDelta = 10.0 * std::log10(1.41);
  const Result mono = measure(sine(48000, 1000, -20, 5, 1), 1, 48000);

  for (const int channels : {6, 8}) {
    for (const int surround : {4, 5}) {
      const Result only =
          measure(sineInChannels(48000, 1000, -20, 5, channels, {surround}),
                  channels, 48000);
      FP_CHECK(only.measured);
      FP_CHECK_NEAR(only.lufs - mono.lufs, expectedDelta, 1e-9,
                    "surround weight 1.41");
    }
  }
  // The 8-channel layout has two more surrounds (indices 6 and 7), same weight.
  const Result extra =
      measure(sineInChannels(48000, 1000, -20, 5, 8, {6}), 8, 48000);
  FP_CHECK(extra.measured);
  FP_CHECK_NEAR(extra.lufs - mono.lufs, expectedDelta, 1e-9,
                "8-channel surround weight 1.41");
}

FP_TEST(meter_lfe_channel_is_excluded) {
  // Index 3 is the LFE: weight 0 in both 6- and 8-channel layouts, so a stream
  // that only carries LFE has no measurable loudness.
  FP_CHECK(!measure(sineInChannels(48000, 1000, -20, 3, 6, {3}), 6, 48000)
                .measured);
  FP_CHECK(!measure(sineInChannels(48000, 1000, -20, 3, 8, {3}), 8, 48000)
                .measured);
}

// MARK: - peak tracking

FP_TEST(meter_peak_is_the_pre_filter_sample_maximum) {
  // The peak is tracked on the raw sample before K-weighting: a full-scale
  // spike in an otherwise -20 dBFS tone must be reported as exactly 1.0 (the
  // filter would ring and change it).
  auto samples = sine(48000, 1000, -20, 3, 2);
  samples[1000 * 2] = 1.0f;
  const Result result = measure(samples, 2, 48000);
  FP_CHECK(result.measured);
  FP_CHECK_EQ(result.peak, 1.0);
  FP_CHECK_NEAR(result.lufs, -17.02, 0.05,
                "a single spike barely moves the loudness");
}

FP_TEST(meter_non_finite_stream_is_not_measured) {
  // Garbage floats cannot produce a loudness: every block energy is NaN, so no
  // block passes the absolute gate. A NaN sample compares false against the
  // running peak, so it never becomes the reported peak.
  std::vector<float> samples(48000 * 2,
                             std::numeric_limits<float>::quiet_NaN());
  fp::LoudnessMeter meter(48000, 2);
  meter.feed(samples.data(), 48000);
  double lufs = 7.0;
  double peak = 7.0;
  FP_CHECK(!meter.finish(&lufs, &peak));
  FP_CHECK_EQ(lufs, 7.0);
  FP_CHECK_EQ(peak, 0.0);
}

// MARK: - lifecycle

FP_TEST(meter_reset_allows_reuse) {
  const auto samples = sine(48000, 1000, -20, 3, 2);
  fp::LoudnessMeter meter(48000, 2);
  meter.feed(samples.data(), samples.size() / 2);
  double firstLufs = 0.0;
  double firstPeak = 0.0;
  FP_CHECK(meter.finish(&firstLufs, &firstPeak));

  meter.reset();
  FP_CHECK_EQ(meter.blockCount(), 0u);
  FP_CHECK_EQ(meter.peak(), 0.0);
  FP_CHECK(!meter.finish(nullptr, nullptr));

  meter.feed(samples.data(), samples.size() / 2);
  double secondLufs = 0.0;
  double secondPeak = 0.0;
  FP_CHECK(meter.finish(&secondLufs, &secondPeak));
  FP_CHECK_EQ(secondLufs, firstLufs);
  FP_CHECK_EQ(secondPeak, firstPeak);
}

FP_TEST(meter_finish_is_repeatable) {
  const auto samples = sine(48000, 1000, -20, 3, 2);
  fp::LoudnessMeter meter(48000, 2);
  meter.feed(samples.data(), samples.size() / 2);
  double firstLufs = 0.0;
  double firstPeak = 0.0;
  FP_CHECK(meter.finish(&firstLufs, &firstPeak));
  double secondLufs = 0.0;
  double secondPeak = 0.0;
  FP_CHECK(meter.finish(&secondLufs, &secondPeak));
  FP_CHECK_EQ(firstLufs, secondLufs);
  FP_CHECK_EQ(firstPeak, secondPeak);
  // Null out-parameters are allowed (useful when only the peak is wanted).
  FP_CHECK(meter.finish(nullptr, nullptr));
}

// MARK: - construction / geometry

FP_TEST(meter_channel_count_zero_is_clamped_to_mono) {
  fp::LoudnessMeter clamped(48000, 0);
  FP_CHECK_EQ(clamped.channelCount(), 1u);
  FP_CHECK_EQ(clamped.hopFrames(), 4800u);

  const auto samples = sine(48000, 1000, -23, 5, 1);
  fp::LoudnessMeter mono(48000, 1);
  clamped.feed(samples.data(), samples.size());
  mono.feed(samples.data(), samples.size());
  double a = 0.0;
  double b = 0.0;
  double peakA = 0.0;
  double peakB = 0.0;
  FP_CHECK(clamped.finish(&a, &peakA));
  FP_CHECK(mono.finish(&b, &peakB));
  FP_CHECK_EQ(a, b);
  FP_CHECK_EQ(peakA, peakB);
}

FP_TEST(meter_zero_sample_rate_falls_back_to_44_1k) {
  // [LoudnessMath.swift:136] the meter's fallback is 44.1 kHz (the filter
  // builder's own fallback is 48 kHz, but the meter always passes a valid rate).
  fp::LoudnessMeter meter(0, 2);
  FP_CHECK_EQ(meter.sampleRate(), 44100u);
  FP_CHECK_EQ(meter.hopFrames(), 4410u);
}

FP_TEST(meter_hop_frames_follow_the_sample_rate) {
  struct Case {
    uint32_t rate;
    size_t hopFrames;
  };
  const Case cases[] = {{44100, 4410}, {48000, 4800}, {96000, 9600}, {8000, 800}};
  for (const Case& c : cases) {
    fp::LoudnessMeter meter(c.rate, 2);
    FP_CHECK_EQ(meter.sampleRate(), c.rate);
    FP_CHECK_EQ(meter.hopFrames(), c.hopFrames);
  }
}

// MARK: - long-form sanity against the analytic response

namespace {

double magnitudeDb(const fp::Biquad& biquad, double frequency,
                   double sampleRate) {
  const double w = 2.0 * kPi * frequency / sampleRate;
  const std::complex<double> z1 = std::polar(1.0, -w);
  const std::complex<double> num =
      biquad.b0 + biquad.b1 * z1 + biquad.b2 * z1 * z1;
  const std::complex<double> den = 1.0 + biquad.a1 * z1 + biquad.a2 * z1 * z1;
  return 20.0 * std::log10(std::abs(num / den));
}

}  // namespace

FP_TEST(meter_long_form_sine_matches_analytic_k_weighting) {
  // Independent check, not a second copy of the implementation: a steady
  // 1 kHz sine has a mean square of A^2/2, K-weighting scales it by |H(1kHz)|^2
  // (computed here from the coefficients' z-transform), and every 400 ms block
  // of a 30 s tone is large enough to gate. So the measured LUFS must equal
  // -0.691 + 10*log10(A^2/2 * |H|^2) to well under a milli-LU.
  const double fs = 48000.0;
  const fp::KWeighting filters = fp::kWeightingFilters(fs);
  const double gainDb = magnitudeDb(filters.shelf, 1000.0, fs) +
                        magnitudeDb(filters.highPass, 1000.0, fs);
  const double gain = std::pow(10.0, gainDb / 20.0);

  for (const double rmsDb : {-20.0, -6.0}) {
    const double amplitude = std::sqrt(2.0) * std::pow(10.0, rmsDb / 20.0);
    const double meanSquare = amplitude * amplitude / 2.0 * gain * gain;
    const double expected =
        fp::kLoudnessOffset + 10.0 * std::log10(meanSquare);
    const Result result = measure(sine(fs, 1000, rmsDb, 30, 1), 1, 48000);
    FP_CHECK(result.measured);
    FP_CHECK_NEAR(result.lufs, expected, 1e-3,
                  "long-form 1 kHz sine vs analytic K-weighting");
    FP_CHECK_NEAR(result.peak, amplitude, 1e-6, "long-form peak");
  }
}
