// End-to-end test of the C ABI + core facade + library layer.
//
// This is the test that proves the Swift host can actually drive the core: it
// starts the core exactly like AppDelegate will, then speaks the same JSON the
// injected bridge sends, and checks the replies the renderer depends on.

#include <chrono>
#include <condition_variable>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "fp/core.h"
#include "fp/json.hpp"
#include "fp/platform.hpp"
#include "test_util.hpp"

namespace {

struct Reply {
  std::string json;
  std::string error;
  bool received = false;
};

void replyCallback(uint64_t, const char* json, const char* error, void* user) {
  auto* reply = static_cast<Reply*>(user);
  reply->received = true;
  if (json != nullptr) reply->json = json;
  if (error != nullptr) reply->error = error;
}

struct CoreFixture {
  std::string dir;
  bool started = false;

  explicit CoreFixture(const std::string& tag) {
    dir = fptest::tempDir(tag);
    fp::Json config = fp::Json::object();
    config.set("config_db", fp::Json::string(fptest::joinNative(dir, "freeplayer.db")));
    // The id has to be the running host's: the core derives the path grammar
    // from it, so a hardcoded "macos" makes every containment check use POSIX
    // rules on a Windows path.
    config.set("platform", fp::Json::string(
                                fp::platform::separator() == '\\' ? "windows" : "macos"));
    config.set("app_support", fp::Json::string(dir));
    started = fp_core_start(config.dump().c_str()) == 0;
  }
  ~CoreFixture() {
    fp_core_stop();
    fptest::removeDir(dir);
  }

  Reply call(const std::string& method, const std::string& argsJson) {
    Reply reply;
    fp_core_invoke(method.c_str(), argsJson.c_str(), 1, replyCallback, &reply);
    return reply;
  }
};

}  // namespace

FP_TEST(capi_starts_and_exposes_methods) {
  CoreFixture fixture("capi_start");
  FP_CHECK(fixture.started);
  FP_CHECK_EQ(fp_core_ready(), 1);
  const char* methods = fp_core_methods_json();
  FP_CHECK(methods != nullptr);
  const std::string list = methods;
  for (const char* method : {"getSetting", "setSetting", "getTracks", "getTrack",
                             "getPlaylists", "createPlaylist", "playEnd",
                             "getStats", "queryStats", "loudnessStatus", "isSetup"}) {
    FP_CHECK(list.find(method) != std::string::npos);
  }
  FP_CHECK_EQ(fp_core_has_method("getTracks"), 1);
  FP_CHECK_EQ(fp_core_has_method("setLibraryDir"), 0);  // host-only, not a bridge method
}

FP_TEST(capi_settings_round_trip) {
  CoreFixture fixture("capi_settings");
  FP_CHECK(fixture.started);

  Reply set = fixture.call("setSetting", R"([{"key":"volume","value":"0.5"}])");
  FP_CHECK(set.error.empty());
  FP_CHECK_EQ(set.json, std::string("true"));

  Reply get = fixture.call("getSetting", R"(["volume"])");
  FP_CHECK_EQ(get.json, std::string("\"0.5\""));

  // Missing key -> JSON null, which is what the renderer's getOr() handles.
  Reply missing = fixture.call("getSetting", R"(["nope"])");
  FP_CHECK_EQ(missing.json, std::string("null"));

  // library_dir is a native-only trust anchor; the renderer cannot set it.
  Reply refused = fixture.call("setSetting", R"([{"key":"library_dir","value":"/tmp"}])");
  FP_CHECK_EQ(refused.json, std::string("false"));

  // Unknown keys are rejected by the allowlist instead of being stored.
  Reply unknown = fixture.call("setSetting", R"([{"key":"evil","value":"1"}])");
  FP_CHECK_EQ(unknown.json, std::string("false"));
}

FP_TEST(capi_is_setup_shape) {
  CoreFixture fixture("capi_setup");
  FP_CHECK(fixture.started);
  Reply reply = fixture.call("isSetup", "[]");
  FP_CHECK(reply.error.empty());
  const fp::Json value = fp::Json::parse(reply.json);
  FP_CHECK(value.isObject());
  FP_CHECK(!value.getBool("setup", true));
  FP_CHECK(value["libraryDir"].isNull());
}

FP_TEST(capi_tracks_and_playlists) {
  CoreFixture fixture("capi_tracks");
  FP_CHECK(fixture.started);

  Reply tracks = fixture.call("getTracks", R"([{"search":"","sortBy":"imported_at","sortDir":"DESC"}])");
  FP_CHECK(tracks.error.empty());
  FP_CHECK(fp::Json::parse(tracks.json).isArray());
  FP_CHECK_EQ(fp::Json::parse(tracks.json).size(), 0u);

  Reply count = fixture.call("getTrackCount", "[]");
  FP_CHECK_EQ(count.json, std::string("0"));

  Reply created = fixture.call("createPlaylist", R"([{"name":"Chill","description":""}])");
  FP_CHECK(created.error.empty());
  const fp::Json id = fp::Json::parse(created.json);
  FP_CHECK(id.isInteger());
  FP_CHECK(id.asInt64() > 0);

  Reply playlists = fixture.call("getPlaylists", "[]");
  FP_CHECK(playlists.error.empty());
  const fp::Json list = fp::Json::parse(playlists.json);
  FP_CHECK(list.isArray());
  FP_CHECK_EQ(list.size(), 1u);
  FP_CHECK_EQ(list.at(0).getString("name"), std::string("Chill"));

  // Invalid playlist payloads reject rather than replying a dict.
  Reply invalid = fixture.call("createPlaylist", R"([{"name":""}])");
  FP_CHECK_EQ(invalid.json, std::string());
  FP_CHECK_EQ(invalid.error, std::string("invalid playlist"));
}

FP_TEST(capi_unknown_method_rejects) {
  CoreFixture fixture("capi_unknown");
  FP_CHECK(fixture.started);
  Reply reply = fixture.call("noSuchMethod", "[]");
  FP_CHECK(reply.error.find("not implemented") != std::string::npos);
}

FP_TEST(capi_stats_shape) {
  CoreFixture fixture("capi_stats");
  FP_CHECK(fixture.started);
  Reply stats = fixture.call("getStats", R"(["plays"])");
  FP_CHECK(stats.error.empty());
  const fp::Json value = fp::Json::parse(stats.json);
  FP_CHECK(value.isObject());
  for (const char* key : {"totalTime", "totalPlays", "uniqueTracksPlayed",
                          "topTracks", "topArtists", "dailyStats"}) {
    FP_CHECK(value.has(key));
  }
  Reply history = fixture.call("getPlayHistory", "[50]");
  FP_CHECK(history.error.empty());
  FP_CHECK(fp::Json::parse(history.json).isArray());
}

FP_TEST(capi_path_policy_queries) {
  CoreFixture fixture("capi_policy");
  FP_CHECK(fixture.started);
  const std::string library = fptest::joinNative(fixture.dir, "library");
  std::filesystem::create_directories(library);

  // Before a library is chosen nothing is allowed.
  FP_CHECK_EQ(fp_core_is_path_in_library(
                  fptest::joinNative(library, "a.mp3").c_str()),
              0);

  fp_core_set_library_dir(library.c_str());
  FP_CHECK_EQ(fp_core_is_path_in_library(
                  fptest::joinNative(library, "a.mp3").c_str()),
              1);
  FP_CHECK_EQ(fp_core_is_path_in_library("/etc/passwd"), 0);
  FP_CHECK_EQ(fp_core_is_path_in_library(
                  fptest::joinNative(library, "../outside.mp3").c_str()),
              0);
  // Audio-extension allowlist is independent of containment.
  FP_CHECK_EQ(fp_core_is_audio_path(fptest::joinNative(library, "a.flac").c_str()), 1);
  FP_CHECK_EQ(fp_core_is_audio_path(fptest::joinNative(library, "a.txt").c_str()), 0);
}

FP_TEST(capi_trusted_scan_roots_are_process_local) {
  CoreFixture fixture("capi_trust");
  FP_CHECK(fixture.started);
  const std::string root = fixture.dir + "/picked";
  std::filesystem::create_directories(root + "/album");
  // Not exposed as a query over the C ABI, but importFiles uses it; here we
  // only prove the call is accepted and idempotent before/after start.
  fp_core_add_trusted_scan_root(root.c_str());
  fp_core_add_trusted_scan_root(root.c_str());  // deduplicated
  fp_core_add_trusted_scan_root(nullptr);       // safe
}

// ── asynchronous methods over the C ABI ─────────────────────────────────────
// The Swift host calls fp_core_invoke from its UI thread; scan/import/cover
// replies arrive later from a core worker. These tests prove the reply path
// works across threads (the Swift CoreBridge releases its box on the main
// queue for the same reason).

namespace {

struct AsyncReply {
  std::mutex mutex;
  std::condition_variable cv;
  bool done = false;
  std::string json;
  std::string error;
};

void asyncCallback(uint64_t, const char* json, const char* error, void* user) {
  auto* reply = static_cast<AsyncReply*>(user);
  {
    std::lock_guard<std::mutex> lock(reply->mutex);
    if (json != nullptr) reply->json = json;
    if (error != nullptr) reply->error = error;
    reply->done = true;
  }
  reply->cv.notify_one();
}

/// Waits for the asynchronous reply. The reply object is not copyable (it owns
/// a mutex/condvar), so callers pass it in.
void invokeAsync(const std::string& method, const std::string& argsJson,
                 AsyncReply* reply, int timeoutMs = 10000) {
  fp_core_invoke(method.c_str(), argsJson.c_str(), 1, asyncCallback, reply);
  std::unique_lock<std::mutex> lock(reply->mutex);
  reply->cv.wait_for(lock, std::chrono::milliseconds(timeoutMs),
                     [reply] { return reply->done; });
}

/// Host HTTP transport that parks every request until release(): it occupies
/// the worker the async bridge handler runs on, which makes "this method is
/// asynchronous" a deterministic property instead of a race against a fast
/// worker. Requests started after release() complete immediately, so the core
/// worker pool can always drain.
struct BlockingHttpTransport {
  std::mutex mutex;
  std::vector<std::pair<fp_http_done, void*>> parked;
  bool released = false;

  static void get(void* user, const char* /*url*/, fp_http_done done, void* ctx) {
    auto* self = static_cast<BlockingHttpTransport*>(user);
    bool immediate = false;
    {
      std::lock_guard<std::mutex> lock(self->mutex);
      if (self->released) {
        immediate = true;
      } else {
        self->parked.push_back({done, ctx});
        return;
      }
    }
    if (immediate) done(ctx, 0, 0, nullptr, 0, "transport released");
  }

  void release() {
    std::vector<std::pair<fp_http_done, void*>> waiters;
    {
      std::lock_guard<std::mutex> lock(mutex);
      released = true;
      waiters.swap(parked);
    }
    for (auto& waiter : waiters) {
      waiter.first(waiter.second, 0, 0, nullptr, 0, "transport released");
    }
  }
};

/// Installs the blocking transport for the lifetime of the guard and releases
/// every parked request first, so the fixture's fp_core_stop() cannot hang in
/// the worker-pool drain.
struct BlockingHttpTransportGuard {
  BlockingHttpTransport transport;

  BlockingHttpTransportGuard() {
    fp_host_services services{};
    services.http_client.user = &transport;
    services.http_client.get = &BlockingHttpTransport::get;
    fp_core_set_host_services(&services);
  }
  ~BlockingHttpTransportGuard() {
    transport.release();
    fp_core_set_host_services(nullptr);
  }
};

/// Identity text "decoder": the host contract is bytes in, UTF-8 out. It never
/// needs more room than the input, which lets the test drive the ABI's own
/// output buffer with a known reply size.
long identityDecoder(void* /*user*/, const char* bytes, size_t len, char* out,
                     size_t outCap) {
  if (out == nullptr || outCap == 0) return static_cast<long>(len);
  if (outCap < len) return -1;  // the host adapter reports "does not fit"
  std::memcpy(out, bytes, len);
  return static_cast<long>(len);
}

struct TextDecoderGuard {
  TextDecoderGuard() {
    fp_host_services services{};
    services.text_decoder.user = this;
    services.text_decoder.decode = &identityDecoder;
    fp_core_set_host_services(&services);
  }
  ~TextDecoderGuard() { fp_core_set_host_services(nullptr); }
};

/// Minimal valid 16-bit PCM WAV, so the metadata parser can extract a duration
/// and the import pipeline has something real to copy.
void writeWav(const std::string& path, int sampleRate = 44100, int frames = 4410) {
  const int channels = 1;
  const int bits = 16;
  const int dataBytes = frames * channels * (bits / 8);
  std::string out;
  auto put16 = [&out](int v) {
    out.push_back(static_cast<char>(v & 0xFF));
    out.push_back(static_cast<char>((v >> 8) & 0xFF));
  };
  auto put32 = [&out](int v) {
    out.push_back(static_cast<char>(v & 0xFF));
    out.push_back(static_cast<char>((v >> 8) & 0xFF));
    out.push_back(static_cast<char>((v >> 16) & 0xFF));
    out.push_back(static_cast<char>((v >> 24) & 0xFF));
  };
  out += "RIFF";
  put32(36 + dataBytes);
  out += "WAVE";
  out += "fmt ";
  put32(16);
  put16(1);  // PCM
  put16(channels);
  put32(sampleRate);
  put32(sampleRate * channels * (bits / 8));
  put16(channels * (bits / 8));
  put16(bits);
  out += "data";
  put32(dataBytes);
  for (int i = 0; i < frames; ++i) put16(0);
  std::ofstream file(path, std::ios::binary);
  file.write(out.data(), static_cast<std::streamsize>(out.size()));
}

}  // namespace

FP_TEST(capi_scan_directory_is_async_and_respects_trusted_roots) {
  CoreFixture fixture("capi_scan");
  FP_CHECK(fixture.started);
  const std::string source = fptest::joinNative(fixture.dir, "picked");
  std::filesystem::create_directories(fptest::joinNative(source, "sub"));
  writeWav(fptest::joinNative(source, "song.wav"));
  std::ofstream(fptest::joinNative(source, "sub/other.wav"), std::ios::binary)
      << "not really";
  std::ofstream(fptest::joinNative(source, "notes.txt"), std::ios::binary) << "text";

  // Untrusted root: empty array, exactly like the Swift handler. The payload is
  // JSON-encoded (not concatenated) so Windows backslashes stay legal.
  Reply untrusted =
      fixture.call("scanDirectory", "[" + fptest::jsonQuote(source) + "]");
  FP_CHECK_EQ(untrusted.json, std::string("[]"));

  fp_core_add_trusted_scan_root(source.c_str());
  AsyncReply reply;
  invokeAsync("scanDirectory", "[" + fptest::jsonQuote(source) + "]", &reply);
  FP_CHECK(reply.done);
  FP_CHECK(reply.error.empty());
  const fp::Json value = fp::Json::parse(reply.json);
  FP_CHECK(value.isObject());
  FP_CHECK(!value.getBool("truncated", true));
  FP_CHECK(value.getInt64("scannedCount", 0) >= 3);
  const fp::Json files = value["files"];
  FP_CHECK(files.isArray());
  FP_CHECK_EQ(files.size(), 2u);  // both .wav files, no .txt
}

FP_TEST(capi_import_files_async_end_to_end) {
  CoreFixture fixture("capi_import");
  FP_CHECK(fixture.started);
  const std::string library = fptest::joinNative(fixture.dir, "library");
  const std::string source = fptest::joinNative(fixture.dir, "picked");
  std::filesystem::create_directories(library);
  std::filesystem::create_directories(source);
  fp_core_set_library_dir(library.c_str());
  fp_core_add_trusted_scan_root(source.c_str());
  const std::string songSource = fptest::joinNative(source, "song.wav");
  writeWav(songSource);

  // Files outside a trusted root are rejected before any work happens.
  Reply bad = fixture.call("importFiles", R"([{"files":["/etc/passwd"]}])");
  FP_CHECK_EQ(bad.json.find("bad import payload") != std::string::npos, true);

  AsyncReply reply;
  invokeAsync("importFiles", "[{\"files\":[" + fptest::jsonQuote(songSource) + "]}]",
              &reply);
  FP_CHECK(reply.done);
  FP_CHECK(reply.error.empty());
  const fp::Json result = fp::Json::parse(reply.json);
  FP_CHECK_EQ(result.getInt64("imported", -1), static_cast<int64_t>(1));
  FP_CHECK_EQ(result.getInt64("skipped", -1), static_cast<int64_t>(0));
  FP_CHECK_EQ(result["errors"].size(), 0u);

  // The file landed under <library>/<artist>/<album>/ and the row is readable
  // through the ordinary synchronous bridge surface.
  const std::string imported =
      fptest::joinNative(library, "Unknown Artist/Unknown Album/song.wav");
  FP_CHECK(std::filesystem::exists(imported));
  Reply tracks = fixture.call("getTracks", R"([{"search":"","sortBy":"imported_at","sortDir":"DESC"}])");
  const fp::Json rows = fp::Json::parse(tracks.json);
  FP_CHECK_EQ(rows.size(), 1u);
  FP_CHECK_EQ(rows.at(0).getString("file_name"), std::string("song.wav"));
  FP_CHECK_EQ(rows.at(0).getString("file_path"), imported);
  FP_CHECK(rows.at(0).getDouble("duration", 0.0) > 0.0);
}

// ── fp_core_invoke_sync: async methods and small buffers ────────────────────
// The host glue calls fp_core_invoke_sync from platform code. Its completion
// callback used to capture stack locals by reference; for an asynchronous
// method the worker then wrote through a dangling pointer once the helper had
// returned (stack-use-after-return). The shared-state fix must return 0 for an
// asynchronous method and stay memory-safe when the reply arrives later.

FP_TEST(capi_invoke_sync_async_method_is_safe) {
  CoreFixture fixture("capi_sync_async");
  FP_CHECK(fixture.started);
  BlockingHttpTransportGuard transport;

  // Park every worker on an async HTTP call (the pool is capped at four), so
  // scanDirectory below cannot finish before fp_core_invoke_sync returns. The
  // host part is a numeric public address: the core's SSRF policy resolves it
  // with getaddrinfo(), and a literal needs no DNS, so the test stays offline.
  for (int i = 0; i < 4; ++i) {
    fp_core_invoke("httpGetJson", R"(["https://93.184.216.34/x.json"])", 1, nullptr,
                   nullptr);
  }

  const std::string root = fptest::joinNative(fixture.dir, "scanroot");
  std::filesystem::create_directories(root);
  fp_core_add_trusted_scan_root(root.c_str());

  char out[512];
  std::memset(out, 'X', sizeof(out));
  const std::string args = "[" + fptest::jsonQuote(root) + "]";
  const int result = fp_core_invoke_sync("scanDirectory", args.c_str(), out, sizeof(out));
  // Asynchronous: the helper reports "unknown" instead of blocking or reading a
  // result that does not exist yet. The reply lands later on the shared state.
  FP_CHECK_EQ(result, 0);
  FP_CHECK_EQ(out[0], 'X');  // untouched: no truncated/fabricated JSON

  // Releasing the transport lets the parked requests (and the queued scan)
  // finish; the fixture's fp_core_stop() drains them. The old implementation
  // wrote to this test's dead stack frame when it did.
  transport.transport.release();
}

FP_TEST(capi_invoke_sync_rejects_truncated_output) {
  CoreFixture fixture("capi_sync_small");
  FP_CHECK(fixture.started);
  Reply set = fixture.call("setSetting", R"([{"key":"volume","value":"0.5"}])");
  FP_CHECK(set.error.empty());

  // getSetting("volume") replies `"0.5"` (5 bytes); a 3-byte buffer cannot hold
  // it. Silently writing `"0` and reporting success would hand the host invalid
  // JSON, so the helper must fail and say why.
  char out[3];
  std::memset(out, 'X', sizeof(out));
  FP_CHECK_EQ(fp_core_invoke_sync("getSetting", R"(["volume"])", out, sizeof(out)), 0);
  FP_CHECK_EQ(out[2], '\0');  // still NUL terminated, never an unterminated buffer
  char error[512];
  std::memset(error, 0, sizeof(error));
  fp_core_last_error(error, static_cast<int>(sizeof(error)));
  FP_CHECK(std::string(error).find("buffer") != std::string::npos);

  // An exactly fitting buffer (5 bytes + NUL) succeeds and yields valid JSON.
  char exact[6];
  std::memset(exact, 'X', sizeof(exact));
  FP_CHECK_EQ(fp_core_invoke_sync("getSetting", R"(["volume"])", exact, sizeof(exact)), 1);
  FP_CHECK_EQ(std::string(exact), std::string("\"0.5\""));
  FP_CHECK(fp::Json::parse(exact).isString());

  // fp_core_last_error keeps its contract when ITS buffer is small: it reports
  // the exposed (truncated) length and never replaces the stored message with
  // "buffer too small" while the caller is reading it.
  char small[5];
  std::memset(small, 'X', sizeof(small));
  const int exposed = fp_core_last_error(small, static_cast<int>(sizeof(small)));
  FP_CHECK_EQ(exposed, 4);
  FP_CHECK_EQ(small[4], '\0');
  char again[512];
  std::memset(again, 0, sizeof(again));
  fp_core_last_error(again, static_cast<int>(sizeof(again)));
  FP_CHECK(std::string(again).find("buffer") != std::string::npos);
}

FP_TEST(capi_decode_text_rejects_truncated_output) {
  TextDecoderGuard decoder;
  // Identity decoder: "hello" needs 5 bytes, so a 3-byte buffer cannot hold the
  // UTF-8 result. The old code returned 5 (as if all bytes were written) after
  // silently truncating to "he"; the host would then build a broken string.
  char out[3];
  std::memset(out, 'X', sizeof(out));
  FP_CHECK_EQ(fp_core_decode_text("hello", 5, out, sizeof(out)), -1);
  FP_CHECK_EQ(out[2], '\0');
  char error[512];
  std::memset(error, 0, sizeof(error));
  fp_core_last_error(error, static_cast<int>(sizeof(error)));
  FP_CHECK(std::string(error).find("buffer") != std::string::npos);

  char big[16];
  std::memset(big, 0, sizeof(big));
  FP_CHECK_EQ(fp_core_decode_text("hello", 5, big, sizeof(big)), 5);
  FP_CHECK_EQ(std::string(big), std::string("hello"));
}
