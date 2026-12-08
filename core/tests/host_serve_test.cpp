// Tests for the platform-neutral URL-scheme serving C ABI: bundled assets,
// library media streaming with Range, navigation lockdown and host diagnostics
// channels. These are the pieces the WebKit scheme handler used to implement
// in Swift and every future host (WebView2/Android) must share.

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include "fp/core.h"
#include "fp/core.hpp"
#include "fp/json.hpp"
#include "fp/library.hpp"
#include "fp/platform.hpp"
#include "test_util.hpp"

namespace {

void writeBytes(const std::string& path, const std::string& bytes) {
  std::filesystem::create_directories(std::filesystem::path(path).parent_path());
  std::ofstream out(path, std::ios::binary);
  out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
}

std::string readText(const std::string& path) {
  std::ifstream in(path);
  return std::string((std::istreambuf_iterator<char>(in)),
                     std::istreambuf_iterator<char>());
}

struct MediaFixture {
  std::string dir;
  std::string library;
  bool started = false;

  explicit MediaFixture(const std::string& tag) {
    dir = fptest::tempDir(tag);
    library = fptest::joinNative(dir, "library");
    std::filesystem::create_directories(library);
    fp::Json config = fp::Json::object();
    config.set("config_db",
               fp::Json::string(fptest::joinNative(dir, "freeplayer.db")));
    config.set("library_dir", fp::Json::string(library));
    config.set("platform", fp::Json::string(
                                fp::platform::separator() == '\\' ? "windows" : "macos"));
    config.set("app_support", fp::Json::string(dir));
    config.set("diagnostics_dir", fp::Json::string(fptest::joinNative(dir, "logs")));
    started = fp_core_start(config.dump().c_str()) == 0;
  }

  ~MediaFixture() {
    fp_core_stop();
    fptest::removeDir(dir);
  }
};

}  // namespace

// ── app:// bundled assets ───────────────────────────────────────────────────

FP_TEST(host_serve_asset_lookup_and_read) {
  const std::string root = fptest::tempDir("serve_asset");
  writeBytes(root + "/index.html", "<html></html>");
  writeBytes(root + "/assets/app.js", "console.log(1)");
  writeBytes(root + "/sp ace.txt", "hello");

  char mime[64] = {0};
  int64_t size = 0;
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "app://index.html", mime, sizeof(mime), &size), 1);
  FP_CHECK_EQ(std::string(mime), std::string("text/html; charset=utf-8"));
  FP_CHECK_EQ(size, static_cast<int64_t>(13));

  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "app:///assets/app.js", mime, sizeof(mime), &size), 1);
  FP_CHECK_EQ(std::string(mime), std::string("text/javascript"));

  // Percent-encoded names decode; bare paths work too.
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "fpapp://sp%20ace.txt", mime, sizeof(mime), &size), 1);
  FP_CHECK_EQ(std::string(mime), std::string("text/plain; charset=utf-8"));
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "/assets/app.js", mime, sizeof(mime), &size), 1);

  // Nothing may escape web_root, and missing files are a clean miss.
  writeBytes(root + "/../outside.txt", "nope");
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "app://../outside.txt", mime, sizeof(mime), &size), 0);
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "app://missing.js", mime, sizeof(mime), &size), 0);
  FP_CHECK_EQ(fp_core_asset_lookup(root.c_str(), "app://%2e%2e/outside.txt", mime, sizeof(mime), &size), 0);

  std::vector<char> data(64, 0);
  int64_t readSize = 0;
  FP_CHECK_EQ(fp_core_asset_read(root.c_str(), "app://assets/app.js", data.data(),
                                 data.size(), &readSize), 1);
  FP_CHECK_EQ(std::string(data.data(), static_cast<size_t>(readSize)), std::string("console.log(1)"));
  // Too small a buffer reports the requirement instead of truncating.
  char tiny[2];
  FP_CHECK_EQ(fp_core_asset_read(root.c_str(), "app://assets/app.js", tiny, sizeof(tiny), &readSize), -1);
  FP_CHECK_EQ(readSize, static_cast<int64_t>(14));
  fptest::removeDir(root);
}

// ── media:// streaming + Range ─────────────────────────────────────────────

FP_TEST(host_serve_media_full_and_ranges) {
  MediaFixture fixture("serve_media");
  FP_CHECK(fixture.started);
  const std::string audio = fixture.library + "/tone.flac";
  std::string payload;
  for (int i = 0; i < 100; ++i) payload.push_back(static_cast<char>('A' + i % 26));
  writeBytes(audio, payload);

  char mime[64] = {0};
  fp_media_stream* stream = nullptr;
  int64_t total = 0, offset = 0, length = 0;
  int partial = -1;
  FP_CHECK_EQ(fp_core_media_open(audio.c_str(), nullptr, &stream, &total, &offset, &length,
                                 &partial, mime, sizeof(mime)), 1);
  FP_CHECK_EQ(total, 100);
  FP_CHECK_EQ(offset, 0);
  FP_CHECK_EQ(length, 100);
  FP_CHECK_EQ(partial, 0);
  FP_CHECK_EQ(std::string(mime), std::string("audio/flac"));
  std::string collected;
  char chunk[30];
  for (;;) {
    const int64_t got = fp_core_media_read(stream, chunk, sizeof(chunk));
    if (got <= 0) break;
    collected.append(chunk, static_cast<size_t>(got));
  }
  FP_CHECK_EQ(collected, payload);
  fp_core_media_close(stream);

  auto openRange = [&](const char* header, int64_t* outOffset, int64_t* outLength,
                       int* outPartial) -> fp_media_stream* {
    fp_media_stream* ranged = nullptr;
    int64_t t = 0;
    if (fp_core_media_open(audio.c_str(), header, &ranged, &t, outOffset, outLength,
                           outPartial, nullptr, 0) != 1) {
      return nullptr;
    }
    return ranged;
  };

  stream = openRange("bytes=10-19", &offset, &length, &partial);
  FP_CHECK(stream != nullptr);
  FP_CHECK_EQ(offset, 10);
  FP_CHECK_EQ(length, 10);
  FP_CHECK_EQ(partial, 1);
  std::string ranged;
  while (true) {
    const int64_t got = fp_core_media_read(stream, chunk, sizeof(chunk));
    if (got <= 0) break;
    ranged.append(chunk, static_cast<size_t>(got));
  }
  FP_CHECK_EQ(ranged, payload.substr(10, 10));
  fp_core_media_close(stream);

  stream = openRange("bytes=90-", &offset, &length, &partial);
  FP_CHECK(stream != nullptr);
  FP_CHECK_EQ(offset, 90);
  FP_CHECK_EQ(length, 10);
  fp_core_media_close(stream);

  stream = openRange("bytes=-5", &offset, &length, &partial);
  FP_CHECK(stream != nullptr);
  FP_CHECK_EQ(offset, 95);
  FP_CHECK_EQ(length, 5);
  fp_core_media_close(stream);

  // Clamped end, case-insensitive unit, whitespace tolerance.
  stream = openRange("Bytes=0-999 ", &offset, &length, &partial);
  FP_CHECK(stream != nullptr);
  FP_CHECK_EQ(length, 100);
  fp_core_media_close(stream);

  // Unsatisfiable / unsupported ranges are reported as -2 so the host can send 416.
  fp_media_stream* invalid = nullptr;
  int64_t t = 0;
  FP_CHECK_EQ(fp_core_media_open(audio.c_str(), "bytes=5-3", &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -2);
  FP_CHECK_EQ(t, 100);
  FP_CHECK_EQ(fp_core_media_open(audio.c_str(), "bytes=x", &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -2);
  FP_CHECK_EQ(fp_core_media_open(audio.c_str(), "bytes=9999-", &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -2);

  // Library policy denial is distinct from "missing" so hosts can answer 403 vs 404.
  const std::string outside = fixture.dir + "/outside.flac";
  writeBytes(outside, payload);
  FP_CHECK_EQ(fp_core_media_open(outside.c_str(), nullptr, &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -3);
  const std::string text = fixture.library + "/notes.txt";
  writeBytes(text, "hi");
  FP_CHECK_EQ(fp_core_media_open(text.c_str(), nullptr, &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -3);
  const std::string missing = fixture.library + "/missing.flac";
  FP_CHECK_EQ(fp_core_media_open(missing.c_str(), nullptr, &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), 0);

  // Empty file: whole-file read is fine, any explicit range is unsatisfiable.
  const std::string empty = fixture.library + "/empty.flac";
  writeBytes(empty, "");
  fp_media_stream* emptyStream = nullptr;
  FP_CHECK_EQ(fp_core_media_open(empty.c_str(), nullptr, &emptyStream, &t, &offset, &length,
                                 &partial, nullptr, 0), 1);
  FP_CHECK_EQ(t, 0);
  FP_CHECK_EQ(length, 0);
  FP_CHECK_EQ(partial, 0);
  fp_core_media_close(emptyStream);
  FP_CHECK_EQ(fp_core_media_open(empty.c_str(), "bytes=0-", &invalid, &t, &offset, &length,
                                 &partial, nullptr, 0), -2);
  FP_CHECK_EQ(t, 0);
}

// ── navigation lockdown ────────────────────────────────────────────────────

FP_TEST(host_serve_navigation_policy) {
  // Bundled UI schemes are always allowed.
  FP_CHECK_EQ(fp_core_navigation_allowed("app://index.html", nullptr, "app", 1), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("APP://index.html", nullptr, "app", 1), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("fpapp://index.html", nullptr, "app,fpapp", 1), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("fpapp://index.html", nullptr, "app", 1), 0);

  // Anything else is blocked in bundle builds.
  FP_CHECK_EQ(fp_core_navigation_allowed("https://example.com/", nullptr, "app", 1), 0);
  FP_CHECK_EQ(fp_core_navigation_allowed("file:///etc/passwd", nullptr, "app", 1), 0);
  FP_CHECK_EQ(fp_core_navigation_allowed("data:text/html,x", nullptr, "app", 1), 0);
  FP_CHECK_EQ(fp_core_navigation_allowed("", nullptr, "app", 1), 0);

  // Dev builds may navigate within the configured origin (scheme+host+port).
  FP_CHECK_EQ(fp_core_navigation_allowed("http://127.0.0.1:5173/index.html",
                                         "http://127.0.0.1:5173/", "app", 0), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("http://127.0.0.1:5173/other",
                                         "http://127.0.0.1:5173/", "app", 0), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("http://127.0.0.1:9999/",
                                         "http://127.0.0.1:5173/", "app", 0), 0);
  FP_CHECK_EQ(fp_core_navigation_allowed("https://example.com/",
                                         "http://127.0.0.1:5173/", "app", 0), 0);
  FP_CHECK_EQ(fp_core_navigation_allowed("https://example.com/",
                                         "https://example.com/index", "app", 0), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("https://example.com:443/",
                                         "https://example.com/index", "app", 0), 1);
  FP_CHECK_EQ(fp_core_navigation_allowed("https://example.com:8443/",
                                         "https://example.com/index", "app", 0), 0);
}

// ── diagnostics channels ───────────────────────────────────────────────────

FP_TEST(host_serve_diagnostic_channels) {
  MediaFixture fixture("serve_diag");
  FP_CHECK(fixture.started);
  auto& core = fp::Core::instance();
  FP_CHECK(core.library().setSetting("diagnostics_enabled", "1"));
  fp_core_diagnostic_channel("scheme-diag", "first line");
  fp_core_diagnostic_channel("scheme-diag", "second line");
  // Channel names are sanitised before they reach the filesystem.
  fp_core_diagnostic_channel("a/b", "sanitised");

  const std::string dir = core.diagnosticsDir();
  FP_CHECK(!dir.empty());
  std::string first = readText(dir + "/scheme-diag.log");
  FP_CHECK(first.find("first line") != std::string::npos);
  FP_CHECK(first.find("second line") != std::string::npos);
  FP_CHECK(std::filesystem::exists(dir + "/ab.log"));

  // The same enable flag gates host channels: off writes nothing.
  FP_CHECK(core.library().setSetting("diagnostics_enabled", "0"));
  const auto before = std::filesystem::file_size(dir + "/scheme-diag.log");
  fp_core_diagnostic_channel("scheme-diag", "must not appear");
  FP_CHECK_EQ(std::filesystem::file_size(dir + "/scheme-diag.log"), before);
}
