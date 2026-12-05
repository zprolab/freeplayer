/* FreePlayer portable core — fp_decoder -> PcmSource adapter.
 *
 * The C ABI's fp_decoder is the host's audio decoder (AVFoundation on macOS,
 * Media Foundation on Windows, JNI on Android): open a path, read interleaved
 * float32 frames at the source rate, close. This file adapts that C table to
 * fp::PcmSource so the portable LoudnessAnalyzer can own the decode-loop policy
 * (the one-hour cap, completeness checking, and the rule that a partial read is
 * a failure). Decoding never happens in the core.
 *
 * The analyzer — not this adapter — enforces kMaxAnalysisSeconds
 * (3600 s): the adapter exposes the decoder's whole stream and stops calling
 * read() when the analyzer has consumed enough. That keeps the cap in one
 * place, shared with every other PcmSource (tests, future hosts that can hand
 * over a bounded stream).
 *
 * measureFile() is the only entry point other translation units need; it is
 * declared in loudness_analyze.cpp rather than a public header because it is an
 * implementation detail of the sweep.
 */
#include <cstdint>
#include <string>

#include "fp/loudness.hpp"
#include "host.hpp"

namespace fp {
namespace loudness {
namespace {

/* Owns one open fp_decoder connection. open() is explicit (it carries the
 * path); close() runs exactly once from the destructor, so a failure anywhere
 * in the analyzer's read loop still releases the decoder. */
class HostDecoderSource final : public PcmSource {
 public:
  explicit HostDecoderSource(const fp_decoder& decoder) : decoder_(decoder) {}

  HostDecoderSource(const HostDecoderSource&) = delete;
  HostDecoderSource& operator=(const HostDecoderSource&) = delete;

  ~HostDecoderSource() override { close(); }

  /* Returns false when the host decoder declined the file (unsupported
   * container, missing/corrupt bytes, no audio track). */
  bool open(const std::string& path) {
    if (!usable(decoder_)) return false;
    uint32_t sampleRate = 0;
    uint16_t channels = 0;
    double durationSeconds = 0.0;
    if (decoder_.open(decoder_.user, path.c_str(), &sampleRate, &channels,
                      &durationSeconds) == 0) {
      return false;
    }
    sampleRate_ = sampleRate;
    channels_ = channels;
    durationSeconds_ = durationSeconds;
    opened_ = true;
    return true;
  }

  bool info(uint32_t* sampleRate, uint16_t* channels,
            double* durationSeconds) override {
    if (!opened_) return false;
    *sampleRate = sampleRate_;
    *channels = channels_;
    *durationSeconds = durationSeconds_;
    return true;
  }

  long read(float* interleaved, uint32_t maxFrames) override {
    if (!opened_ || interleaved == nullptr || maxFrames == 0) return -1;
    const long frames = decoder_.read(decoder_.user, interleaved, maxFrames);
    // PcmSource already uses -1 for "decode error"; normalize any other
    // negative host value to it. An overrun (more frames than requested) has
    // already corrupted the caller's buffer, so report a decode error instead
    // of trusting the returned geometry.
    if (frames < 0) return -1;
    if (static_cast<uint64_t>(frames) > maxFrames) return -1;
    return frames;
  }

 private:
  static bool usable(const fp_decoder& decoder) {
    return decoder.user != nullptr && decoder.open != nullptr &&
           decoder.read != nullptr && decoder.close != nullptr;
  }

  void close() {
    if (!opened_) return;
    opened_ = false;
    // usable() guaranteed a non-null close() before open() succeeded.
    decoder_.close(decoder_.user);
  }

  fp_decoder decoder_{};
  bool opened_ = false;
  uint32_t sampleRate_ = 0;
  uint16_t channels_ = 0;
  double durationSeconds_ = 0.0;
};

}  // namespace

/* Decode `path` through the installed host decoder and measure it with the
 * portable analyzer. Returns false and fills `error` when no decoder is
 * installed, the host cannot open the file, or the analysis policy rejects the
 * stream (garbled mid-stream read, truncated against its declared duration,
 * non-finite samples, or no block above the absolute gate). */
bool measureFile(const std::string& path, double* lufs, double* peak,
                 std::string* error) {
  if (!host::hasDecoder()) {
    if (error != nullptr) *error = "decoder not available";
    return false;
  }
  // Copy the table once: a host swapping services concurrently must not make
  // the connection use function pointers from two different installs.
  const fp_decoder decoder = host::decoder();
  HostDecoderSource source(decoder);
  if (!source.open(path)) {
    if (error != nullptr) *error = "loudness: decoder could not open the file";
    return false;
  }
  return LoudnessAnalyzer::measure(source, lufs, peak, error);
}

}  // namespace loudness
}  // namespace fp
