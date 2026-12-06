// FreePlayer Windows host — `--self-test`.
//
// Exercises the parts of the Windows host that a screenshot cannot prove:
//   * the portable core starting against a temp profile with platform "windows",
//   * the import pipeline writing a generated WAV through the real Library,
//   * the Media Foundation decoder feeding loudness analysis,
//   * the WIC image codec re-encoding a plugin cover,
//   * the code-page text decoder behind getLrc.
// It runs without creating a window or the loopback server, so CI (and a
// developer on a headless session) can gate the host mechanisms directly.
#include "self_test.hpp"

#include <windows.h>

#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <vector>

#include "fp/core.h"
#include "fp/json.hpp"
#include "host_services.hpp"
#include "win_util.hpp"

namespace fp {
namespace win {
namespace {

struct Reply {
  std::mutex mutex;
  std::condition_variable condition;
  bool done = false;
  std::string json;
  std::string error;
};

void replyTrampoline(uint64_t, const char* json, const char* error, void* user) {
  auto* reply = static_cast<Reply*>(user);
  {
    std::lock_guard<std::mutex> lock(reply->mutex);
    if (json != nullptr) reply->json = json;
    if (error != nullptr) reply->error = error;
    reply->done = true;
  }
  reply->condition.notify_all();
}

bool invoke(const std::string& method, const std::string& argsJson,
            fp::Json* result, std::string* error) {
  Reply reply;
  fp_core_invoke(method.c_str(), argsJson.c_str(), 1, replyTrampoline, &reply);
  std::unique_lock<std::mutex> lock(reply.mutex);
  if (!reply.condition.wait_for(lock, std::chrono::seconds(120),
                                [&reply] { return reply.done; })) {
    if (error != nullptr) *error = "timeout: " + method;
    return false;
  }
  if (!reply.error.empty()) {
    if (error != nullptr) *error = reply.error;
    return false;
  }
  if (result != nullptr) *result = fp::Json::parse(reply.json);
  return true;
}

bool invokeSync(const std::string& method, const std::string& argsJson,
                fp::Json* result) {
  std::vector<char> buffer(4 * 1024 * 1024);
  if (fp_core_invoke_sync(method.c_str(), argsJson.c_str(), buffer.data(),
                          buffer.size()) == 0) {
    return false;
  }
  *result = fp::Json::parse(std::string(buffer.data()));
  return true;
}

std::string base64Encode(const std::string& bytes) {
  static const char kAlphabet[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((bytes.size() + 2) / 3) * 4);
  size_t i = 0;
  while (i + 3 <= bytes.size()) {
    const uint32_t chunk = (static_cast<uint8_t>(bytes[i]) << 16) |
                           (static_cast<uint8_t>(bytes[i + 1]) << 8) |
                           static_cast<uint8_t>(bytes[i + 2]);
    out.push_back(kAlphabet[(chunk >> 18) & 63]);
    out.push_back(kAlphabet[(chunk >> 12) & 63]);
    out.push_back(kAlphabet[(chunk >> 6) & 63]);
    out.push_back(kAlphabet[chunk & 63]);
    i += 3;
  }
  const size_t rest = bytes.size() - i;
  if (rest == 1) {
    const uint32_t chunk = static_cast<uint8_t>(bytes[i]) << 16;
    out.push_back(kAlphabet[(chunk >> 18) & 63]);
    out.push_back(kAlphabet[(chunk >> 12) & 63]);
    out.push_back('=');
    out.push_back('=');
  } else if (rest == 2) {
    const uint32_t chunk = (static_cast<uint8_t>(bytes[i]) << 16) |
                           (static_cast<uint8_t>(bytes[i + 1]) << 8);
    out.push_back(kAlphabet[(chunk >> 18) & 63]);
    out.push_back(kAlphabet[(chunk >> 12) & 63]);
    out.push_back(kAlphabet[(chunk >> 6) & 63]);
    out.push_back('=');
  }
  return out;
}

/// 2 s mono 16-bit PCM sine at 48 kHz: enough for the importer's metadata reader
/// and for Media Foundation to decode a real PCM stream.
std::string makeWave() {
  constexpr uint32_t kRate = 48000;
  constexpr uint16_t kChannels = 1;
  constexpr uint32_t kFrames = kRate * 2;
  const uint32_t dataBytes = kFrames * kChannels * 2;
  std::string out(44 + dataBytes, '\0');
  auto le16 = [&out](size_t at, uint16_t value) {
    out[at] = static_cast<char>(value & 0xFF);
    out[at + 1] = static_cast<char>((value >> 8) & 0xFF);
  };
  auto le32 = [&out](size_t at, uint32_t value) {
    out[at] = static_cast<char>(value & 0xFF);
    out[at + 1] = static_cast<char>((value >> 8) & 0xFF);
    out[at + 2] = static_cast<char>((value >> 16) & 0xFF);
    out[at + 3] = static_cast<char>((value >> 24) & 0xFF);
  };
  std::memcpy(out.data(), "RIFF", 4);
  le32(4, 36 + dataBytes);
  std::memcpy(out.data() + 8, "WAVEfmt ", 8);
  le32(16, 16);
  le16(20, 1);  // PCM
  le16(22, kChannels);
  le32(24, kRate);
  le32(28, kRate * kChannels * 2);
  le16(32, static_cast<uint16_t>(kChannels * 2));
  le16(34, 16);
  std::memcpy(out.data() + 36, "data", 4);
  le32(40, dataBytes);
  for (uint32_t frame = 0; frame < kFrames; ++frame) {
    const double t = static_cast<double>(frame) / kRate;
    const double sample = std::sin(2.0 * 3.14159265358979323846 * 440.0 * t) * 0.25;
    const int16_t pcm = static_cast<int16_t>(sample * 32767.0);
    le16(44 + static_cast<size_t>(frame) * 2, static_cast<uint16_t>(pcm));
  }
  return out;
}

bool writeFile(const std::string& path, const std::string& bytes) {
  std::ofstream out(std::filesystem::path(win::widen(path)),
                    std::ios::binary | std::ios::trunc);
  if (!out) return false;
  out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  return static_cast<bool>(out);
}

int failures = 0;

void check(bool condition, const char* what) {
  std::printf("%s  %s\n", condition ? "PASS" : "FAIL", what);
  if (!condition) ++failures;
}

}  // namespace

int RunSelfTest() {
  const std::string base = win::environment("TEMP") + "\\freeplayer-selftest-" +
                           std::to_string(GetCurrentProcessId());
  std::error_code ec;
  std::filesystem::remove_all(std::filesystem::path(win::widen(base)), ec);
  std::filesystem::create_directories(std::filesystem::path(win::widen(base)), ec);
  const std::string libraryDir = base + "\\library";
  const std::string sourceDir = base + "\\source";
  std::filesystem::create_directories(std::filesystem::path(win::widen(libraryDir)), ec);
  std::filesystem::create_directories(std::filesystem::path(win::widen(sourceDir)), ec);
  const std::string audioPath = sourceDir + "\\self-test.wav";
  check(writeFile(audioPath, makeWave()), "write generated WAV");

  fp::Json config = fp::Json::object();
  config.set("config_db", fp::Json::string(base + "\\freeplayer.db"));
  config.set("platform", fp::Json::string("windows"));
  config.set("app_support", fp::Json::string(base));
  config.set("diagnostics_dir", fp::Json::string(base + "\\diagnostics"));
  config.set("plugins_dir", fp::Json::string(base + "\\plugins"));
  config.set("library_dir", fp::Json::string(libraryDir));
  fp::Json modes = fp::Json::array();
  modes.push(fp::Json::string("copy"));
  config.set("allowed_import_modes", std::move(modes));
  const bool coreStarted = fp_core_start(config.dump().c_str()) == 0;
  check(coreStarted, "fp_core_start with platform windows");
  if (!coreStarted) {
    std::printf("SELFTEST FAILED (core did not start)\n");
    return 1;
  }
  InstallHostServices();
  fp_core_set_library_dir(libraryDir.c_str());
  fp_core_add_trusted_scan_root(sourceDir.c_str());

  fp::Json reply;
  std::string error;
  const std::string importArgs =
      "[{\"files\":[" + fp::Json::string(audioPath).dump() + "]}]";
  check(invoke("importFiles", importArgs, &reply, &error), "importFiles async reply");
  check(reply.getInt64("imported", 0) == 1, "importFiles imported one track");

  fp::Json tracks;
  check(invokeSync("getTracks", R"([{"search":"","sortBy":"imported_at","sortDir":"DESC"}])",
                   &tracks),
        "getTracks sync reply");
  check(tracks.isArray() && tracks.size() == 1, "library has exactly one row");
  int64_t trackId = 0;
  if (tracks.isArray() && tracks.size() > 0) {
    trackId = tracks.at(0).getInt64("id", 0);
  }
  check(trackId > 0, "track id resolved");

  // Media Foundation -> BS.1770 analyzer.
  fp::Json loudness;
  check(invoke("analyzeLoudness", R"([{"limit":1}])", &loudness, &error),
        "analyzeLoudness through the MF decoder");
  check(loudness.getInt64("analyzed", 0) == 1, "one track measured");
  fp::Json track;
  check(invokeSync("getTrack", "[" + std::to_string(trackId) + "]", &track),
        "getTrack after analysis");
  const bool hasLoudness = track.isObject() && track.has("loudness_lufs") &&
                           track["loudness_lufs"].isNumber();
  check(hasLoudness, "loudness_lufs stored");
  if (hasLoudness) {
    std::printf("      loudness_lufs=%.2f peak=%.3f\n",
                track["loudness_lufs"].asDouble(),
                track["track_peak"].isNumber() ? track["track_peak"].asDouble() : 0.0);
  }

  // WIC: 1x1 PNG -> JPEG through saveCover.
  static const char* const kTinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const std::string coverArgs =
      "[" + std::to_string(trackId) + "," + fp::Json::string(kTinyPngBase64).dump() + "]";
  fp::Json coverReply;
  check(invoke("saveCover", coverArgs, &coverReply, &error),
        "saveCover through the WIC codec");
  check(coverReply.getBool("success", false), "saveCover reported success");
  fp::Json covered;
  invokeSync("getTrack", "[" + std::to_string(trackId) + "]", &covered);
  const std::string coverPath = covered.isObject() ? covered.getString("cover_path") : "";
  check(!coverPath.empty() && win::fileExists(coverPath), "cover file written");

  // Code-page chain: a GBK sidecar inside the library must come back as UTF-8.
  // (The policy rejects lyrics outside the library, like the media:// handler.)
  const std::string lrcPath = libraryDir + "\\self-test.lrc";
  std::string raw = "[00:01.00]";
  raw.push_back(static_cast<char>(0xB2));  // "测" in GBK
  raw.push_back(static_cast<char>(0xE2));
  raw.push_back(static_cast<char>(0xCA));  // "试" in GBK
  raw.push_back(static_cast<char>(0xD4));
  check(writeFile(lrcPath, raw), "write GBK-encoded .lrc");
  const std::string setLrcArgs =
      "[{\"trackId\":" + std::to_string(trackId) + ",\"lrcPath\":" +
      fp::Json::string(lrcPath).dump() + "}]";
  check(invokeSync("setLrc", setLrcArgs, &reply), "setLrc sync reply");
  fp::Json lrc;
  check(invoke("getLrc", "[" + std::to_string(trackId) + "]", &lrc, &error),
        "getLrc async reply");
  const std::string content = lrc.isObject() ? lrc.getString("content") : "";
  check(content == "[00:01.00]测试", "GBK lyrics decoded to UTF-8");
  if (content != "[00:01.00]测试") {
    std::printf("      got=[%s] hex=", content.c_str());
    for (unsigned char c : content) std::printf("%02X ", c);
    std::printf("\n");
    std::vector<char> decoded(raw.size() * 4 + 16, 0);
    const int written = fp_core_decode_text(raw.data(), raw.size(), decoded.data(),
                                            decoded.size());
    std::printf("      fp_core_decode_text=%d hex=", written);
    for (int i = 0; i < written && i < 32; ++i) {
      std::printf("%02X ", static_cast<unsigned char>(decoded[static_cast<size_t>(i)]));
    }
    std::printf("\n");
  }

  fp_core_stop();
  std::filesystem::remove_all(std::filesystem::path(win::widen(base)), ec);
  std::printf("\n%s (%d failure%s)\n", failures == 0 ? "SELFTEST PASSED" : "SELFTEST FAILED",
              failures, failures == 1 ? "" : "s");
  return failures == 0 ? 0 : 1;
}

}  // namespace win
}  // namespace fp
