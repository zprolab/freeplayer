/* FreePlayer core — unit tests for the whole-file analysis policy.
 *
 * LoudnessAnalyzer is the portable half of Swift's Loudness.measure: it decides
 * how much audio to read (one-hour cap, declared duration), when a stream is
 * complete, and when the result must be reported as a failure instead of being
 * stored as the track's loudness. These tests drive it through mock PcmSources
 * that misbehave in the ways a host decoder can.
 */
#include <algorithm>
#include <cmath>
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

std::vector<float> sine(double sampleRate, double frequency, double rmsDb,
                        double seconds, int channels) {
  const double amplitude = std::sqrt(2.0) * std::pow(10.0, rmsDb / 20.0);
  const size_t frames = static_cast<size_t>(sampleRate * seconds);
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

/* Direct meter run, used as the reference the analyzer must agree with. */
bool meterMeasure(const std::vector<float>& interleaved, int channels,
                  uint32_t sampleRate, double* lufs, double* peak) {
  fp::LoudnessMeter meter(sampleRate, static_cast<uint16_t>(channels));
  meter.feed(interleaved.data(),
             interleaved.size() / static_cast<size_t>(channels));
  return meter.finish(lufs, peak);
}

struct Analysis {
  bool measured = false;
  double lufs = 0.0;
  double peak = 0.0;
  std::string error;
};

Analysis analyze(fp::PcmSource& source) {
  Analysis result;
  result.measured =
      fp::LoudnessAnalyzer::measure(source, &result.lufs, &result.peak,
                                    &result.error);
  return result;
}

bool contains(const std::string& text, const std::string& needle) {
  return text.find(needle) != std::string::npos;
}

/* In-memory host decoder. Knobs inject the failures a real decoder has:
 * an unreadable format description, a decode error mid-stream, an early end of
 * stream, small reads, or an overrun bug. */
class MockSource : public fp::PcmSource {
 public:
  MockSource(uint32_t sampleRate, uint16_t channels,
             std::vector<float> samples, double durationSeconds)
      : rate_(sampleRate),
        channels_(channels),
        samples_(std::move(samples)),
        duration_(durationSeconds) {}

  bool info(uint32_t* sampleRate, uint16_t* channels,
            double* durationSeconds) override {
    if (!infoOk) return false;
    *sampleRate = rate_;
    *channels = channels_;
    *durationSeconds = duration_;
    return true;
  }

  long read(float* interleaved, uint32_t maxFrames) override {
    ++readCalls_;
    if (failAfterFrames >= 0 &&
        served_ >= static_cast<uint64_t>(failAfterFrames)) {
      return -1;  // decoder error, like AVAssetReader status == .failed
    }
    if (overrun) {
      return static_cast<long>(maxFrames) + 1;  // lies; writes nothing
    }
    const size_t channelCount = channels_ == 0 ? 1 : channels_;
    const size_t totalFrames = samples_.size() / channelCount;
    if (served_ >= totalFrames) return 0;  // end of stream
    size_t frames = std::min<size_t>(maxFrames, totalFrames - served_);
    if (maxFramesPerRead > 0) frames = std::min(frames, maxFramesPerRead);
    std::copy_n(samples_.data() + served_ * channelCount, frames * channelCount,
                interleaved);
    served_ += frames;
    return static_cast<long>(frames);
  }

  bool infoOk = true;
  long failAfterFrames = -1;  // -1: never fail
  bool overrun = false;
  size_t maxFramesPerRead = 0;  // 0: no extra limit

  uint64_t servedFrames() const { return served_; }
  uint64_t readCalls() const { return readCalls_; }

 private:
  uint32_t rate_;
  uint16_t channels_;
  std::vector<float> samples_;
  double duration_;
  uint64_t served_ = 0;
  uint64_t readCalls_ = 0;
};

/* An engine that never reports end of stream, for the analysis-cap tests. */
class InfiniteSource : public fp::PcmSource {
 public:
  InfiniteSource(uint32_t sampleRate, uint16_t channels, double durationSeconds)
      : rate_(sampleRate), channels_(channels), duration_(durationSeconds) {}

  bool info(uint32_t* sampleRate, uint16_t* channels,
            double* durationSeconds) override {
    *sampleRate = rate_;
    *channels = channels_;
    *durationSeconds = duration_;
    return true;
  }

  long read(float* interleaved, uint32_t maxFrames) override {
    const size_t channelCount = channels_;
    for (size_t frame = 0; frame < maxFrames; ++frame) {
      const float value = static_cast<float>(
          0.5 * std::sin(2.0 * kPi * 100.0 *
                         static_cast<double>(served_ + frame) /
                         static_cast<double>(rate_)));
      for (size_t channel = 0; channel < channelCount; ++channel) {
        interleaved[frame * channelCount + channel] = value;
      }
    }
    served_ += maxFrames;
    return static_cast<long>(maxFrames);
  }

  uint64_t servedFrames() const { return served_; }

 private:
  uint32_t rate_;
  uint16_t channels_;
  double duration_;
  uint64_t served_ = 0;
};

}  // namespace

// MARK: - happy path

FP_TEST(analyzer_matches_the_streaming_meter) {
  const auto samples = sine(48000, 1000, -20, 5, 2);
  MockSource source(48000, 2, samples, 5.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK(analysis.error.empty());

  double meterLufs = 0.0;
  double meterPeak = 0.0;
  FP_CHECK(meterMeasure(samples, 2, 48000, &meterLufs, &meterPeak));
  FP_CHECK_EQ(analysis.lufs, meterLufs);
  FP_CHECK_EQ(analysis.peak, meterPeak);
}

FP_TEST(analyzer_tiny_reads_match_one_shot) {
  // A host that hands out one frame per call must not change the measurement.
  const auto samples = sine(48000, 440, -18, 2, 2);
  MockSource source(48000, 2, samples, 2.0);
  source.maxFramesPerRead = 1;
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);

  double meterLufs = 0.0;
  double meterPeak = 0.0;
  FP_CHECK(meterMeasure(samples, 2, 48000, &meterLufs, &meterPeak));
  FP_CHECK_EQ(analysis.lufs, meterLufs);
  FP_CHECK_EQ(analysis.peak, meterPeak);
  FP_CHECK(source.readCalls() > 1000);
}

FP_TEST(analyzer_reports_the_pre_filter_peak) {
  auto samples = sine(48000, 1000, -20, 3, 2);
  samples[100 * 2] = 1.0f;
  MockSource source(48000, 2, samples, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_EQ(analysis.peak, 1.0);
}

FP_TEST(analyzer_accepts_unknown_duration) {
  // A container that does not declare a duration is read to end of stream.
  const auto samples = sine(48000, 1000, -20, 3, 2);
  MockSource source(48000, 2, samples,
                    std::numeric_limits<double>::quiet_NaN());
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_EQ(source.servedFrames(), samples.size() / 2);

  double meterLufs = 0.0;
  double meterPeak = 0.0;
  FP_CHECK(meterMeasure(samples, 2, 48000, &meterLufs, &meterPeak));
  FP_CHECK_EQ(analysis.lufs, meterLufs);
}

FP_TEST(analyzer_reads_no_more_than_the_declared_duration) {
  // Five seconds of samples, three seconds declared: measure the first three.
  const auto fiveSeconds = sine(48000, 1000, -20, 5, 2);
  const auto threeSeconds = sine(48000, 1000, -20, 3, 2);
  MockSource source(48000, 2, fiveSeconds, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_EQ(source.servedFrames(), 48000u * 3u);

  double meterLufs = 0.0;
  double meterPeak = 0.0;
  FP_CHECK(meterMeasure(threeSeconds, 2, 48000, &meterLufs, &meterPeak));
  FP_CHECK_EQ(analysis.lufs, meterLufs);
}

FP_TEST(analyzer_tolerates_encoder_padding_shortfall) {
  // Container says 3.0 s, the decoder yields 2.95 s (encoder delay): within the
  // 100 ms tolerance this is a clean end of stream, not a truncated read.
  const auto samples = sine(48000, 1000, -20, 2.95, 2);
  MockSource source(48000, 2, samples, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_NEAR(analysis.lufs, -17.02, 0.1, "padded-duration stream");
  FP_CHECK_EQ(source.servedFrames(), static_cast<uint64_t>(48000.0 * 2.95));
}

// MARK: - analysis cap

FP_TEST(analyzer_caps_a_long_declared_file_at_one_hour) {
  // DURATION 7200 s at 800 Hz: the analyzer must stop after exactly 3600 s of
  // frames and still produce a measurement. 800 Hz keeps the fixture cheap
  // while exercising the real cap arithmetic.
  const uint32_t rate = 800;
  const uint64_t capFrames = 2880000;  // 3600 * 800
  const auto samples = sine(rate, 90, -12, 3600.0, 1);
  FP_CHECK_EQ(static_cast<uint64_t>(samples.size()), capFrames);

  MockSource source(rate, 1, samples, 7200.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_EQ(source.servedFrames(), capFrames);
  FP_CHECK_NEAR(analysis.lufs, -12.0, 1.0, "one-hour cap measurement");
}

FP_TEST(analyzer_caps_an_endless_stream_at_one_hour) {
  // No declared duration and no end of stream: the analyzer must still stop at
  // the cap instead of reading forever.
  const uint32_t rate = 800;
  const uint64_t capFrames = 2880000;
  InfiniteSource source(rate, 1, std::numeric_limits<double>::quiet_NaN());
  const Analysis analysis = analyze(source);
  FP_CHECK(analysis.measured);
  FP_CHECK_EQ(source.servedFrames(), capFrames);
  FP_CHECK(std::isfinite(analysis.lufs));
  FP_CHECK(analysis.lufs > fp::kAbsoluteGateLufs);
}

// MARK: - format failures

FP_TEST(analyzer_reports_a_missing_format) {
  MockSource source(48000, 2, {}, 3.0);
  source.infoOk = false;
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "info"));
  FP_CHECK_EQ(source.readCalls(), 0u);
}

FP_TEST(analyzer_rejects_a_zero_sample_rate) {
  MockSource source(0, 2, {}, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "sample rate"));
}

FP_TEST(analyzer_rejects_zero_channels) {
  MockSource source(48000, 0, {}, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "zero channels"));
}

FP_TEST(analyzer_rejects_an_implausible_channel_count) {
  MockSource source(48000, 600, {}, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "channel count"));
}

FP_TEST(analyzer_rejects_a_duration_shorter_than_one_frame) {
  MockSource source(48000, 2, {}, 1e-9);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "shorter than one frame"));
}

// MARK: - decoder failures (must never become a stored measurement)

FP_TEST(analyzer_rejects_a_decoder_error_and_keeps_outputs_untouched) {
  // [Loudness.swift:102-106] a failed read means the bytes measured are not the
  // whole track: fail, leave the outputs alone, let the DB set
  // loudness_failed.
  const auto samples = sine(48000, 1000, -20, 5, 2);
  MockSource source(48000, 2, samples, 5.0);
  source.failAfterFrames = 48000;  // fail after one second
  Analysis analysis;
  double lufs = 1234.0;
  double peak = 5678.0;
  const bool ok =
      fp::LoudnessAnalyzer::measure(source, &lufs, &peak, &analysis.error);
  FP_CHECK(!ok);
  FP_CHECK(contains(analysis.error, "decoder failed"));
  FP_CHECK_EQ(lufs, 1234.0);
  FP_CHECK_EQ(peak, 5678.0);
}

FP_TEST(analyzer_rejects_a_truncated_read) {
  // Declared 3 s but the decoder stops after 1 s: reporting the 1 s measurement
  // would make the track play at the wrong level.
  const auto samples = sine(48000, 1000, -20, 1, 2);
  MockSource source(48000, 2, samples, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "ended early"));
}

FP_TEST(analyzer_rejects_garbled_non_finite_samples) {
  // One NaN early in the stream would only poison the blocks it touches, so the
  // rest of the file could still produce a plausible-looking value. The
  // analyzer rejects it outright (the Swift side saw this via AVAssetReader
  // status; the portable core cannot, so it inspects the PCM).
  auto samples = sine(48000, 1000, -20, 3, 2);
  samples[2 * 50000] = std::numeric_limits<float>::quiet_NaN();
  MockSource source(48000, 2, samples, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "non-finite"));
}

FP_TEST(analyzer_rejects_a_buffer_overrun) {
  // A buggy host that claims more frames than it was asked for must be stopped
  // before the geometry corrupts the measurement.
  const auto samples = sine(48000, 1000, -20, 3, 2);
  MockSource source(48000, 2, samples, 3.0);
  source.overrun = true;
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "overran"));
}

// MARK: - ungated results are failures, not zero loudness

FP_TEST(analyzer_rejects_a_stream_shorter_than_one_block) {
  const auto samples = sine(48000, 1000, -20, 0.2, 2);
  MockSource source(48000, 2, samples, 0.2);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "gate"));
}

FP_TEST(analyzer_rejects_silence) {
  const auto samples = std::vector<float>(48000 * 2 * 3, 0.0f);
  MockSource source(48000, 2, samples, 3.0);
  const Analysis analysis = analyze(source);
  FP_CHECK(!analysis.measured);
  FP_CHECK(contains(analysis.error, "gate"));
}
