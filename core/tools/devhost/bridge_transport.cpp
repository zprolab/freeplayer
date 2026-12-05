// FreePlayer fp_devhost — bridge transport + injected renderer script.

#include "bridge_transport.hpp"

#include <sys/stat.h>

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "fp/core.h"
#include "fp/json.hpp"

namespace devhost {
namespace {

constexpr size_t kMaxTextFileBytes = 8u * 1024u * 1024u;

std::string lower(std::string text) {
  for (char& c : text) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return text;
}

bool isRegularFile(const std::string& path) {
  struct stat st {};
  return ::stat(path.c_str(), &st) == 0 && S_ISREG(st.st_mode);
}

bool readTextFile(const std::string& path, std::string* out) {
  std::ifstream file(path, std::ios::binary);
  if (!file) return false;
  std::string data((std::istreambuf_iterator<char>(file)),
                   std::istreambuf_iterator<char>());
  if (data.size() > kMaxTextFileBytes) return false;
  *out = std::move(data);
  return true;
}

/// File stem without its extension ("tone-a.wav" -> "tone-a").
std::string stemOf(const std::string& fileName) {
  const size_t dot = fileName.find_last_of('.');
  if (dot == std::string::npos || dot == 0) return fileName;
  return fileName.substr(0, dot);
}

std::string extensionOf(const std::string& fileName) {
  const size_t dot = fileName.find_last_of('.');
  if (dot == std::string::npos || dot + 1 >= fileName.size()) return std::string();
  return lower(fileName.substr(dot + 1));
}

std::string parentDir(const std::string& path) {
  const size_t slash = path.find_last_of('/');
  if (slash == std::string::npos) return std::string();
  if (slash == 0) return "/";
  return path.substr(0, slash);
}

/// Sidecar `.lrc` next to an audio file, matching the shipped shell's
/// Metadata.findSidecarLrc: exact stem match wins, otherwise the first
/// (deterministically sorted) prefix match of at least 8 code points.
std::string findSidecarLrc(const std::string& audioPath) {
  const std::string directory = parentDir(audioPath);
  if (directory.empty()) return std::string();
  const std::string audioStem = lower(stemOf(audioPath.substr(audioPath.find_last_of('/') + 1)));
  namespace fs = std::filesystem;
  std::error_code ec;
  fs::directory_iterator iterator(directory, ec);
  if (ec) return std::string();
  std::vector<std::string> prefixes;
  for (const fs::directory_iterator end; !ec && iterator != end; iterator.increment(ec)) {
    const std::string name = iterator->path().filename().string();
    if (extensionOf(name) != "lrc") continue;
    const std::string stem = lower(stemOf(name));
    if (stem == audioStem) return iterator->path().string();
    if (stem.size() >= 8 && stem.rfind(audioStem, 0) == 0) {
      prefixes.push_back(iterator->path().string());
    }
  }
  std::sort(prefixes.begin(), prefixes.end());
  return prefixes.empty() ? std::string() : prefixes.front();
}

struct PendingReply {
  std::mutex mutex;
  std::condition_variable cv;
  bool done = false;
  std::string json;
  std::string error;
};

struct ReplyContext {
  std::shared_ptr<PendingReply> pending;
};

void replyTrampoline(uint64_t, const char* json, const char* error, void* user) {
  auto* context = static_cast<ReplyContext*>(user);
  {
    std::lock_guard<std::mutex> lock(context->pending->mutex);
    context->pending->done = true;
    if (json != nullptr) context->pending->json = json;
    if (error != nullptr) context->pending->error = error;
  }
  context->pending->cv.notify_all();
  delete context;
}

/// Synchronous invocation for host glue code (getLrc reads a track row this
/// way; the method is core-owned and synchronous, so no worker thread is
/// involved).
bool coreSync(const char* method, const std::string& argsJson, std::string* out) {
  std::vector<char> buffer(512 * 1024);
  if (fp_core_invoke_sync(method, argsJson.c_str(), buffer.data(), buffer.size()) == 0) {
    return false;
  }
  *out = std::string(buffer.data());
  return true;
}

std::string jsonString(const fp::Json& value) { return value.dump(); }


}  // namespace

/// The injected document-start script.
///
/// The platform-neutral `window.freeplayer` shim is NOT duplicated here: it is
/// read from core/bridge/fp-shim.js at process start (see main.cpp `--shim`)
/// and shared byte-for-byte with the Apple/Chromium hosts. The devhost owns
/// only the prelude below, which is the host config the shim is forbidden to
/// write (it may only read `window.__FP_SHELL`):
///
///   * `__FP_SHELL`      platformId + the same-origin media URL prefix,
///   * `__FP_HTTP_BRIDGE` the absolute bridge endpoint the shim POSTs to.
///
/// `baseUrl_` is `http://127.0.0.1:<port>/<token>` and is only known after the
/// HTTP server has bound its port, which is why the prelude is assembled here
/// rather than inside the JS file.
std::string BridgeTransport::shimScript() const {
  std::string script;
  script.reserve(shimSource_.size() + 320);
  script += "window.__FP_SHELL = { platformId: 'devhost', mediaBase: '";
  script += baseUrl_;
  script += "/media?path=' };\n";
  script += "window.__FP_HTTP_BRIDGE = '";
  script += baseUrl_;
  script += "/__fp_bridge';\n";
  script += shimSource_;
  return script;
}

BridgeTransport::BridgeTransport(std::string baseUrl, std::string appSupport,
                                 std::string libraryDir, std::string shimSource)
    : baseUrl_(std::move(baseUrl)),
      appSupport_(std::move(appSupport)),
      libraryDir_(std::move(libraryDir)),
      shimSource_(std::move(shimSource)) {}

bool BridgeTransport::invoke(const std::string& method, const std::string& argsJson,
                             std::string* replyJson, std::string* error) {
  if (method.empty()) {
    *error = "missing method name";
    return false;
  }
  if (!fp_core_has_method(method.c_str())) {
    return hostMethod(method, argsJson, replyJson, error);
  }

  // The reply may arrive on the calling thread (synchronous methods) or later
  // from a core worker (import/cover/reset). The context is heap-allocated and
  // released inside the callback; the trampoline copies the strings before it
  // returns, as the ABI requires.
  auto pending = std::make_shared<PendingReply>();
  auto* context = new ReplyContext{pending};
  fp_core_invoke(method.c_str(), argsJson.c_str(), 1, replyTrampoline, context);

  std::unique_lock<std::mutex> lock(pending->mutex);
  const bool finished = pending->cv.wait_for(
      lock, std::chrono::seconds(120), [&pending] { return pending->done; });
  if (!finished) {
    // The context is intentionally leaked: a late reply still owns it and will
    // free it, which is why the pending box is shared rather than on the stack.
    *error = "bridge call timed out: " + method;
    return false;
  }
  if (!pending->error.empty()) {
    *error = pending->error;
    return false;
  }
  *replyJson = pending->json.empty() ? std::string("null") : pending->json;
  return true;
}

bool BridgeTransport::hostMethod(const std::string& method,
                                 const std::string& argsJson,
                                 std::string* replyJson, std::string* error) {
  fp::Json args = fp::Json::parse(argsJson);
  if (!args.isArray()) args = fp::Json::array();

  // Shim housekeeping: `__ready` / `__dragStart` / `__console` are
  // fire-and-forget notifications (id 0, no pending promise), so the devhost
  // acknowledges them instead of logging "not implemented" for normal boot.
  if (method == "__ready" || method == "__dragStart" || method == "__console") {
    *replyJson = "true";
    return true;
  }

  // ── Track deletion: the shipped shell deletes album-shared artwork too, which
  // the dev host has no UI to confirm. Report it instead of silently lying.
  if (method == "deleteTrack") {
    *error = "deleteTrack is not implemented by fp_devhost";
    return false;
  }

  // ── Network: the macOS host injects URLSession. The dev host deliberately
  // has no outbound transport (a smoke run must never depend on the network).
  if (method == "httpGetJson" || method == "httpGetBase64") {
    *error = "network is not implemented by fp_devhost";
    return false;
  }

  if (method == "getPlatform") {
    *replyJson = jsonString(fp::Json::string("macos"));
    return true;
  }
  if (method == "finishOnboarding") {
    *replyJson = "true";
    return true;
  }
  if (method == "selectLibraryDir") {
    fp::Json reply = fp::Json::object();
    reply.set("libraryDir", fp::Json::string(libraryDir_));
    reply.set("canceled", fp::Json::boolean(false));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "importDialog") {
    // No native picker headless: the UI's cancel path is the honest answer.
    fp::Json reply = fp::Json::object();
    reply.set("canceled", fp::Json::boolean(true));
    reply.set("files", fp::Json::array());
    reply.set("sourceDir", fp::Json::string(""));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "resetDatabase") {
    // The wipe itself is core-owned; this host method is just the confirmation
    // the renderer waits for.
    std::string ignored;
    coreSync("resetDatabaseData", "[]", &ignored);
    *replyJson = "true";
    return true;
  }
  if (method == "playStart") {
    // Play history rows are not persisted by the dev host (the core owns the
    // DB but exposes no playStart method yet); a monotonic id keeps the
    // renderer's session bookkeeping working without pretending otherwise.
    const int64_t id = ++playSessionCounter_;
    *replyJson = std::to_string(id);
    return true;
  }
  if (method == "getLrc") {
    const int64_t trackId = args.size() > 0 ? args.at(0).asInt64(0) : 0;
    if (trackId <= 0) {
      *replyJson = "null";
      return true;
    }
    std::string trackText;
    if (!coreSync("getTrack", "[" + std::to_string(trackId) + "]", &trackText)) {
      *replyJson = "null";
      return true;
    }
    fp::Json track = fp::Json::parse(trackText);
    if (!track.isObject()) {
      *replyJson = "null";
      return true;
    }
    std::string lrcPath = track.getString("lrc_path");
    std::string source = track.getString("lyrics_source");
    const std::string audioPath = track.getString("file_path");
    if (lrcPath.empty() && !audioPath.empty()) {
      // Swift parity: a sidecar next to the library copy is a file baseline.
      lrcPath = findSidecarLrc(audioPath);
      if (!lrcPath.empty() && source.empty()) source = "sidecar";
    }
    if (lrcPath.empty() || !isRegularFile(lrcPath) ||
        fp_core_is_path_in_library(lrcPath.c_str()) == 0) {
      *replyJson = "null";
      return true;
    }
    std::string content;
    if (!readTextFile(lrcPath, &content)) {
      *replyJson = "null";
      return true;
    }
    fp::Json reply = fp::Json::object();
    reply.set("content", fp::Json::string(std::move(content)));
    reply.set("path", fp::Json::string(lrcPath));
    reply.set("source", source.empty() ? fp::Json() : fp::Json::string(source));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "uploadLrc") {
    fp::Json reply = fp::Json::object();
    reply.set("canceled", fp::Json::boolean(true));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "saveCover") {
    fp::Json reply = fp::Json::object();
    reply.set("success", fp::Json::boolean(false));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "analyzeLoudness") {
    // No native decoder headless: report the coverage counters and that zero
    // tracks were measured, which is exactly the shape the sweep loop expects.
    std::string statusText;
    fp::Json reply = fp::Json::object();
    if (coreSync("loudnessStatus", "[]", &statusText)) {
      fp::Json status = fp::Json::parse(statusText);
      if (status.isObject()) {
        for (const auto& member : status.members()) reply.set(member.first, member.second);
      }
    }
    reply.set("analyzed", fp::Json::integer(0));
    reply.set("updated", fp::Json::array());
    *replyJson = reply.dump();
    return true;
  }
  if (method == "getLoginItemSettings") {
    fp::Json reply = fp::Json::object();
    reply.set("openAtLogin", fp::Json::boolean(false));
    *replyJson = reply.dump();
    return true;
  }
  if (method == "setLoginItemSettings" || method == "setAppearance" ||
      method == "sendPlaybackState" || method == "openEqWindow" ||
      method == "openPluginsDir" || method == "setDiagnosticsEnabled") {
    // Window/tray/appearance requests have nothing to act on in a headless
    // host; accepting them keeps the renderer's fire-and-forget calls quiet.
    *replyJson = "true";
    return true;
  }
  if (method == "getDiagnosticsPath") {
    *replyJson = jsonString(fp::Json::string(diagnosticsPath()));
    return true;
  }
  if (method == "clearDiagnostics") {
    std::error_code ec;
    std::filesystem::remove(diagnosticsPath(), ec);
    *replyJson = "true";
    return true;
  }
  if (method == "logDiagnostic") {
    const fp::Json payload = args.size() > 0 && args.at(0).isObject() ? args.at(0) : fp::Json::object();
    const std::string pluginId = payload.getString("pluginId", "app");
    const std::string level = payload.getString("level", "info");
    const std::string message = payload.getString("message");
    std::string writeError;
    appendDiagnostic("[" + level + "] " + pluginId + ": " + message, &writeError);
    *replyJson = "true";
    return true;
  }

  *error = "not implemented by fp_devhost: " + method;
  return false;
}

std::string BridgeTransport::diagnosticsPath() const {
  if (appSupport_.empty()) return "devhost-diagnostics.log";
  return appSupport_ + "/logs/devhost-diagnostics.log";
}

bool BridgeTransport::appendDiagnostic(const std::string& line, std::string* error) {
  const std::string path = diagnosticsPath();
  std::error_code ec;
  std::filesystem::create_directories(std::filesystem::path(path).parent_path(), ec);
  std::ofstream file(path, std::ios::app | std::ios::binary);
  if (!file) {
    if (error != nullptr) *error = "cannot open diagnostics log: " + path;
    return false;
  }
  file << line << "\n";
  return true;
}

}  // namespace devhost
