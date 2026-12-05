/* FreePlayer core — unit tests for the background loudness sweep
 * (loudness::analyzePending, the C++ port of LoudnessAnalyzer.analyzePending).
 *
 * These tests drive the real sweep through the public C ABI: the host decoder is
 * a fake fp_decoder installed with fp_core_set_host_services(), so the whole
 * path under test is the shipping one —
 *
 *   analyzePending -> paths::LibraryPolicy -> fp_decoder -> PcmSource adapter
 *                  -> LoudnessAnalyzer::measure -> Library::updateLoudness
 *
 * The fake emits a known stereo sine (pyloudnorm's -17.02 LUFS reference for
 * -20 dBFS RMS per channel), so a stored measurement can be checked against a
 * direct LoudnessMeter run on the same bytes. The decoder also injects the
 * failures a real one has (unopenable file, mid-stream decode error) and an
 * endless stream for the one-hour analysis cap.
 *
 * Every test that installs services clears them at the end so the global table
 * cannot leak into another test.
 */
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include <unistd.h>

#include "fp/core.h"
#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/loudness.hpp"
#include "fp/paths.hpp"
#include "test_util.hpp"

namespace {

constexpr double kPi = 3.14159265358979323846;

/* Reference tone for the fake decoder: stereo 1 kHz at -20 dBFS RMS for one
 * second, i.e. the XCTest/pyloudnorm vector behind -17.02 LUFS. */
constexpr uint32_t kSineRate = 48000;
constexpr uint16_t kSineChannels = 2;
constexpr double kSineSeconds = 1.0;
constexpr double kSineFrequency = 1000.0;
constexpr double kSineRmsDb = -20.0;

std::vector<float> makeSine(uint32_t sampleRate, uint16_t channels,
                            double frequency, double rmsDb, double seconds) {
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

/* ── fake host decoder ───────────────────────────────────────────────────── */

enum class DecoderBehavior {
  Sine,         // one second of the reference stereo sine, then EOF
  FailOpen,     // host decoder cannot open the file (unsupported container)
  FailRead,     // open succeeds, the first read reports a decode error
  EndlessSine,  // endless 90 Hz mono sine at 800 Hz, two hours declared
};

struct FakeDecoder {
  std::map<std::string, DecoderBehavior> behaviors;
  std::vector<std::string> openOrder;  // every path open() was asked for
  bool open = false;
  uint64_t position = 0;      // frames delivered from the current stream
  uint64_t servedFrames = 0;  // frames the analyzer actually asked for
  int closes = 0;
  DecoderBehavior current = DecoderBehavior::Sine;
  std::vector<float> sine;

  FakeDecoder()
      : sine(makeSine(kSineRate, kSineChannels, kSineFrequency, kSineRmsDb,
                      kSineSeconds)) {}
};

int fakeOpen(void* user, const char* path, uint32_t* sampleRate,
             uint16_t* channels, double* durationSeconds) {
  auto* decoder = static_cast<FakeDecoder*>(user);
  const std::string requested = path != nullptr ? path : std::string();
  decoder->openOrder.push_back(requested);
  decoder->position = 0;
  decoder->servedFrames = 0;
  const auto found = decoder->behaviors.find(requested);
  decoder->current =
      found == decoder->behaviors.end() ? DecoderBehavior::Sine : found->second;
  if (decoder->current == DecoderBehavior::FailOpen) return 0;
  if (decoder->current == DecoderBehavior::EndlessSine) {
    // 800 Hz keeps the two-hour stream small; the analyzer must still stop at
    // the 3600 s (2,880,000 frame) cap.
    *sampleRate = 800;
    *channels = 1;
    *durationSeconds = 7200.0;
  } else {
    *sampleRate = kSineRate;
    *channels = kSineChannels;
    *durationSeconds = kSineSeconds;
  }
  decoder->open = true;
  return 1;
}

long fakeRead(void* user, float* interleaved, uint32_t maxFrames) {
  auto* decoder = static_cast<FakeDecoder*>(user);
  if (!decoder->open || interleaved == nullptr) return -1;
  if (decoder->current == DecoderBehavior::FailRead) return -1;

  if (decoder->current == DecoderBehavior::EndlessSine) {
    const double amplitude = std::sqrt(2.0) * std::pow(10.0, -12.0 / 20.0);
    for (uint32_t frame = 0; frame < maxFrames; ++frame) {
      const double absolute = static_cast<double>(decoder->position + frame);
      interleaved[frame] = static_cast<float>(
          amplitude * std::sin(2.0 * kPi * 90.0 * absolute / 800.0));
    }
    decoder->position += maxFrames;
    decoder->servedFrames += maxFrames;
    return static_cast<long>(maxFrames);
  }

  const uint64_t totalFrames =
      decoder->sine.size() / static_cast<size_t>(kSineChannels);
  if (decoder->position >= totalFrames) return 0;
  const uint64_t remaining = totalFrames - decoder->position;
  const uint64_t frames = std::min<uint64_t>(remaining, maxFrames);
  const size_t sampleOffset =
      static_cast<size_t>(decoder->position) * kSineChannels;
  std::memcpy(interleaved, decoder->sine.data() + sampleOffset,
              static_cast<size_t>(frames) * kSineChannels * sizeof(float));
  decoder->position += frames;
  decoder->servedFrames += frames;
  return static_cast<long>(frames);
}

void fakeClose(void* user) {
  auto* decoder = static_cast<FakeDecoder*>(user);
  decoder->open = false;
  ++decoder->closes;
}

/* Installs the fake table on construction and clears the global services on
 * destruction (so a failed FP_CHECK still cleans up). */
struct FakeHostServices {
  FakeDecoder decoder;

  FakeHostServices() {
    fp_host_services services{};
    services.decoder.user = &decoder;
    services.decoder.open = &fakeOpen;
    services.decoder.read = &fakeRead;
    services.decoder.close = &fakeClose;
    fp_core_set_host_services(&services);
  }
  ~FakeHostServices() {
    fp_host_services zero{};
    fp_core_set_host_services(&zero);
  }
  FakeHostServices(const FakeHostServices&) = delete;
  FakeHostServices& operator=(const FakeHostServices&) = delete;
};

void clearHostServices() {
  fp_host_services zero{};
  fp_core_set_host_services(&zero);
}

/* ── library fixture ─────────────────────────────────────────────────────── */

/* Temporary library whose root is also the path-policy root, so the fixture's
 * tracks pass isPathInLibrary() unless a test deliberately stores an outside
 * path. canonicalize == nullptr keeps the policy lexical: the fake decoder does
 * not need real files, and the containment decision is then deterministic. */
struct SweepFixture {
  std::string dir;
  fp::Library library;
  fp::paths::LibraryPolicy policy;

  explicit SweepFixture(const std::string& tag) {
    dir = fptest::tempDir(tag);
    std::string error;
    FP_CHECK(library.openConfig(dir + "/config.db", &error));
    FP_CHECK(library.openTracks(dir + "/tracks.db", &error));
    policy.libraryRoot = dir;
    policy.style = fp::paths::Style::Posix;
  }
  ~SweepFixture() {
    library.closeAll();
    fptest::removeDir(dir);
  }
  SweepFixture(const SweepFixture&) = delete;
  SweepFixture& operator=(const SweepFixture&) = delete;

  std::string audioPath(const std::string& name) const {
    return dir + "/audio/" + name;
  }

  int64_t addTrack(const std::string& name) {
    const std::string path = audioPath(name);
    fp::Json row = fp::Json::object();
    row.set("title", fp::Json::string(name));
    row.set("duration", fp::Json::real(kSineSeconds));
    row.set("file_path", fp::Json::string(path));
    row.set("file_name", fp::Json::string(name));
    row.set("file_format", fp::Json::string("wav"));
    bool inserted = false;
    FP_CHECK(library.upsertTrack(row, &inserted));
    FP_CHECK(inserted);
    const int64_t id = library.trackIdByPath(path);
    FP_CHECK(id > 0);
    return id;
  }

  int64_t addTrackAt(const std::string& path) {
    // A tampered tracks.db row pointing OUTSIDE the library root. Since D6 the
    // Library write path only stores library-relative paths (an absolute row
    // would read as missing), so the row is seeded directly through SQL.
    fp::Db raw;
    std::string error;
    FP_CHECK(raw.open(library.tracksPath(), &error));
    auto stmt = raw.prepare(
        "INSERT INTO tracks (title, duration, file_path, file_name, file_format)"
        " VALUES ('outside', ?, ?, ?, 'wav')",
        &error);
    FP_CHECK(stmt != nullptr);
    stmt->bind(1, kSineSeconds).bind(2, path).bind(3, path);
    FP_CHECK(stmt->run(&error));
    const int64_t id = raw.lastInsertRowid();
    raw.close();
    return id;
  }
};

/* What a direct LoudnessMeter run reports for the fake decoder's signal; the
 * sweep stores exactly this because the analyzer feeds the same bytes (chunking
 * is bit-invariant). */
struct MeterResult {
  bool measured = false;
  double lufs = 0.0;
  double peak = 0.0;
};

MeterResult referenceMeasurement(const std::vector<float>& interleaved,
                                 uint32_t sampleRate, uint16_t channels) {
  fp::LoudnessMeter meter(sampleRate, channels);
  meter.feed(interleaved.data(),
             interleaved.size() / static_cast<size_t>(channels));
  MeterResult result;
  double lufs = 0.0;
  result.measured = meter.finish(&lufs, &result.peak);
  result.lufs = lufs;
  return result;
}

fp::Json analyze(SweepFixture& fixture, fp::loudness::AnalyzeOptions options) {
  return fp::loudness::analyzePending(fixture.library, fixture.policy, options);
}

/* ── tests ───────────────────────────────────────────────────────────────── */

FP_TEST(loudness_sweep_measures_pending_rows_and_updates_the_database) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_ok");
  const int64_t firstId = fixture.addTrack("one.wav");
  const int64_t secondId = fixture.addTrack("two.wav");
  const int64_t thirdId = fixture.addTrack("three.wav");

  fp::loudness::AnalyzeOptions options;
  options.limit = 2;
  const fp::Json reply = analyze(fixture, options);

  // Reply shape: the four coverage counters (fresh, after the batch) plus what
  // this batch did. `failed` is the database counter, not the run count.
  FP_CHECK(reply.has("total"));
  FP_CHECK(reply.has("measured"));
  FP_CHECK(reply.has("pending"));
  FP_CHECK(reply.has("failed"));
  FP_CHECK(reply.has("analyzed"));
  FP_CHECK(reply.has("updated"));
  FP_CHECK(reply.has("failedThisRun"));
  FP_CHECK_EQ(reply["total"].asInt64(), static_cast<int64_t>(3));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(0));

  const fp::Json& updated = reply["updated"];
  FP_CHECK(updated.isArray());
  FP_CHECK_EQ(updated.size(), 2u);
  FP_CHECK_EQ(updated.at(0)["id"].asInt64(), firstId);
  FP_CHECK_EQ(updated.at(1)["id"].asInt64(), secondId);

  // The stored value must be the same number a direct meter run produces.
  const MeterResult reference = referenceMeasurement(
      host.decoder.sine, kSineRate, kSineChannels);
  FP_CHECK(reference.measured);
  FP_CHECK_NEAR(reference.lufs, -17.02, 0.1, "reference stereo sine loudness");
  FP_CHECK_NEAR(reference.peak, std::sqrt(2.0) * 0.1, 0.001,
                "reference sine peak");

  const fp::Json first = fixture.library.getTrack(firstId);
  FP_CHECK(!first["loudness_lufs"].isNull());
  FP_CHECK_NEAR(first["loudness_lufs"].asDouble(), reference.lufs, 1e-9,
                "stored loudness");
  FP_CHECK_NEAR(first["loudness_peak"].asDouble(), reference.peak, 1e-12,
                "stored peak");
  FP_CHECK_EQ(first["loudness_failed"].asInt64(), static_cast<int64_t>(0));
  // The reply carries the same numbers as the row, so the renderer can patch
  // its in-memory copies without a refetch.
  FP_CHECK_NEAR(updated.at(0)["loudness_lufs"].asDouble(), reference.lufs,
                1e-9, "reply loudness");
  FP_CHECK_NEAR(updated.at(0)["loudness_peak"].asDouble(), reference.peak,
                1e-12, "reply peak");

  // The third row is still untouched and pending.
  const fp::Json third = fixture.library.getTrack(thirdId);
  FP_CHECK(third["loudness_lufs"].isNull());
  FP_CHECK_EQ(third["loudness_failed"].asInt64(), static_cast<int64_t>(0));

  // Every opened decoder connection was closed.
  FP_CHECK_EQ(host.decoder.closes, 2);
  FP_CHECK_EQ(host.decoder.openOrder.size(), 2u);
}

FP_TEST(loudness_sweep_marks_failures_and_retry_failed_re_attempts) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_fail");
  const int64_t unopenableId = fixture.addTrack("unopenable.ogg");
  const int64_t corruptId = fixture.addTrack("corrupt.ogg");
  host.decoder.behaviors[fixture.audioPath("unopenable.ogg")] =
      DecoderBehavior::FailOpen;
  host.decoder.behaviors[fixture.audioPath("corrupt.ogg")] =
      DecoderBehavior::FailRead;

  fp::loudness::AnalyzeOptions options;
  options.limit = 2;
  fp::Json reply = analyze(fixture, options);

  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["updated"].size(), 0u);
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(2));

  for (const int64_t id : {unopenableId, corruptId}) {
    const fp::Json track = fixture.library.getTrack(id);
    FP_CHECK(track["loudness_lufs"].isNull());
    FP_CHECK_EQ(track["loudness_failed"].asInt64(), static_cast<int64_t>(1));
  }

  // A second sweep does not re-attempt flagged rows: they are not pending.
  const size_t opensAfterFirstRun = host.decoder.openOrder.size();
  reply = analyze(fixture, options);
  FP_CHECK_EQ(host.decoder.openOrder.size(), opensAfterFirstRun);
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(2));

  // "Analyze now" (retryFailed) clears the flags and measures the files again;
  // here the decoder can now handle them (e.g. an OS update added the codec).
  host.decoder.behaviors[fixture.audioPath("unopenable.ogg")] =
      DecoderBehavior::Sine;
  host.decoder.behaviors[fixture.audioPath("corrupt.ogg")] =
      DecoderBehavior::Sine;
  options.retryFailed = true;
  reply = analyze(fixture, options);

  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["updated"].size(), 2u);
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(0));
  for (const int64_t id : {unopenableId, corruptId}) {
    const fp::Json track = fixture.library.getTrack(id);
    FP_CHECK(!track["loudness_lufs"].isNull());
    FP_CHECK_EQ(track["loudness_failed"].asInt64(), static_cast<int64_t>(0));
  }
}

FP_TEST(loudness_sweep_measures_the_priority_track_first) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_priority");
  fixture.addTrack("one.wav");
  fixture.addTrack("two.wav");
  const int64_t priorityId = fixture.addTrack("three.wav");

  fp::loudness::AnalyzeOptions options;
  options.limit = 2;
  options.priorityTrackId = priorityId;
  fp::Json reply = analyze(fixture, options);

  // The priority row goes to the front even though it sorts beyond the batch;
  // the batch is then trimmed back to the limit.
  FP_CHECK_EQ(reply["updated"].size(), 2u);
  FP_CHECK_EQ(reply["updated"].at(0)["id"].asInt64(), priorityId);
  FP_CHECK_EQ(reply["updated"].at(1)["id"].asInt64(),
              fixture.library.trackIdByPath(fixture.audioPath("one.wav")));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(host.decoder.openOrder.size(), 2u);
  FP_CHECK_EQ(host.decoder.openOrder.at(0), fixture.audioPath("three.wav"));
  FP_CHECK_EQ(host.decoder.openOrder.at(1), fixture.audioPath("one.wav"));

  // Once the priority row is measured it is no longer eligible; the sweep
  // falls back to the plain id order.
  reply = analyze(fixture, options);
  FP_CHECK_EQ(reply["updated"].size(), 1u);
  FP_CHECK_EQ(reply["updated"].at(0)["id"].asInt64(),
              fixture.library.trackIdByPath(fixture.audioPath("two.wav")));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(host.decoder.openOrder.size(), 3u);
  FP_CHECK_EQ(host.decoder.openOrder.at(2), fixture.audioPath("two.wav"));
}

FP_TEST(loudness_sweep_clamps_the_batch_limit) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_limit");
  for (int i = 0; i < 12; ++i) {
    fixture.addTrack("track" + std::to_string(i) + ".wav");
  }

  // The renderer's limit is untrusted input; the core clamps into [1, 10].
  fp::loudness::AnalyzeOptions options;
  options.limit = 99;
  fp::Json reply = analyze(fixture, options);
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(10));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(10));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(2));

  options.limit = 0;  // clamped up to 1, never "measure nothing"
  reply = analyze(fixture, options);
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(1));

  options.limit = -7;
  reply = analyze(fixture, options);
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(0));
}

FP_TEST(loudness_sweep_skips_paths_outside_the_library) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_outside");
  const int64_t insideId = fixture.addTrack("inside.wav");
  // A tampered tracks.db row pointing outside the library root must be flagged
  // instead of decoded.
  const std::string outsidePath = "/tmp/fp_loudness_sweep_outside_" +
                                  std::to_string(static_cast<long>(::getpid())) +
                                  ".wav";
  const int64_t outsideId = fixture.addTrackAt(outsidePath);
  FP_CHECK(!fixture.policy.isPathInLibrary(outsidePath));

  fp::loudness::AnalyzeOptions options;
  options.limit = 2;
  const fp::Json reply = analyze(fixture, options);

  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["updated"].size(), 1u);
  FP_CHECK_EQ(reply["updated"].at(0)["id"].asInt64(), insideId);
  FP_CHECK_EQ(reply["total"].asInt64(), static_cast<int64_t>(2));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(1));

  const fp::Json outside = fixture.library.getTrack(outsideId);
  FP_CHECK(outside["loudness_lufs"].isNull());
  FP_CHECK_EQ(outside["loudness_failed"].asInt64(), static_cast<int64_t>(1));
  // The decoder was never asked for the outside path.
  FP_CHECK_EQ(host.decoder.openOrder.size(), 1u);
  FP_CHECK_EQ(host.decoder.openOrder.at(0), fixture.audioPath("inside.wav"));
}

FP_TEST(loudness_sweep_without_a_host_decoder_reports_and_leaves_rows_pending) {
  // No fp_decoder installed: the sweep must report the counters instead of
  // crashing or flagging every row failed.
  clearHostServices();
  SweepFixture fixture("loud_sweep_no_decoder");
  const int64_t trackId = fixture.addTrack("one.wav");

  fp::loudness::AnalyzeOptions options;
  options.limit = 2;
  const fp::Json reply = analyze(fixture, options);

  FP_CHECK(reply.has("error"));
  FP_CHECK_EQ(reply["error"].asString(), std::string("decoder not available"));
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["failedThisRun"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["updated"].size(), 0u);
  FP_CHECK_EQ(reply["total"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(0));
  FP_CHECK_EQ(reply["pending"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["failed"].asInt64(), static_cast<int64_t>(0));

  const fp::Json track = fixture.library.getTrack(trackId);
  FP_CHECK(track["loudness_lufs"].isNull());
  FP_CHECK_EQ(track["loudness_failed"].asInt64(), static_cast<int64_t>(0));
}

FP_TEST(loudness_sweep_caps_analysis_at_one_hour_through_the_host_decoder) {
  FakeHostServices host;
  SweepFixture fixture("loud_sweep_cap");
  const int64_t trackId = fixture.addTrack("two-hours.wav");
  host.decoder.behaviors[fixture.audioPath("two-hours.wav")] =
      DecoderBehavior::EndlessSine;

  fp::loudness::AnalyzeOptions options;
  options.limit = 1;
  const fp::Json reply = analyze(fixture, options);

  // The adapter exposes the endless stream; the analyzer stops after exactly
  // 3600 s at 800 Hz. If the cap moved into (or was forgotten by) the adapter
  // this number would differ.
  constexpr uint64_t kCapFrames = 3600ull * 800ull;  // 2,880,000
  FP_CHECK_EQ(host.decoder.servedFrames, kCapFrames);
  FP_CHECK_EQ(reply["analyzed"].asInt64(), static_cast<int64_t>(1));
  FP_CHECK_EQ(reply["measured"].asInt64(), static_cast<int64_t>(1));
  // Same tone as the analyzer's own cap test: -12 dBFS RMS mono reads about
  // -12 LUFS at this rate (the K-weighting is derived for 800 Hz).
  const fp::Json track = fixture.library.getTrack(trackId);
  FP_CHECK(!track["loudness_lufs"].isNull());
  FP_CHECK_NEAR(track["loudness_lufs"].asDouble(), -12.0, 1.0,
                "one-hour cap measurement");
  FP_CHECK_EQ(host.decoder.closes, 1);
}

}  // namespace
