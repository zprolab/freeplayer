// FreePlayer core — C ABI implementation (see fp/core.h for the contract).
//
// The ABI is deliberately tiny: every call crosses as JSON text so the Swift
// host needs no C++ interop and the Windows host no shared C++ runtime ABI.

#include "fp/core.h"

#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

#include "fp/core.hpp"
#include "host.hpp"
#include "fp/json.hpp"

namespace {

std::string g_lastError;
fp_event_cb g_eventSink = nullptr;
void* g_eventUser = nullptr;

/// Copy `text` into a caller-provided buffer, NUL terminating it.
///
/// Returns false when the text does not fit (the buffer still gets a truncated,
/// NUL-terminated prefix so no caller reads uninitialised memory) or when the
/// buffer itself is unusable. Callers must not report success for a truncated
/// value: a cut JSON document is invalid and the host's JSON parser would
/// either reject it or silently drop fields.
bool copyInto(char* buf, size_t buflen, const std::string& text) {
  if (buf == nullptr || buflen == 0) return false;
  const size_t capacity = buflen - 1;
  if (text.size() > capacity) {
    std::memcpy(buf, text.data(), capacity);
    buf[capacity] = '\0';
    return false;
  }
  std::memcpy(buf, text.data(), text.size());
  buf[text.size()] = '\0';
  return true;
}

constexpr const char* kOutputTooSmall = " output buffer too small";

fp::Json parseArgs(const char* argsJson, std::string* error) {
  if (argsJson == nullptr) return fp::Json::array();
  fp::Json args = fp::Json::parse(argsJson, error);
  if (!args.isArray()) {
    if (error != nullptr && error->empty()) *error = "bridge args must be a JSON array";
    return fp::Json::array();
  }
  return args;
}

}  // namespace

extern "C" {

const char* fp_core_version(void) { return "0.1.0"; }

int fp_core_start(const char* configJson) {
  std::string error;
  fp::Json config = fp::Json::parse(configJson != nullptr ? configJson : "{}", &error);
  if (!error.empty() || !config.isObject()) {
    g_lastError = error.empty() ? "config must be a JSON object" : error;
    return 1;
  }
  if (!fp::Core::instance().start(config, &error)) {
    g_lastError = error;
    return 1;
  }
  g_lastError.clear();
  return 0;
}

void fp_core_stop(void) { fp::Core::instance().stop(); }

int fp_core_ready(void) { return fp::Core::instance().ready() ? 1 : 0; }

const char* fp_core_methods_json(void) {
  static std::string cached;
  cached = fp::Core::instance().methods().dump();
  return cached.c_str();
}

int fp_core_has_method(const char* method) {
  return method != nullptr && fp::Core::instance().hasMethod(method) ? 1 : 0;
}

void fp_core_invoke(const char* method, const char* argsJson, uint64_t callId,
                    fp_reply_cb reply, void* user) {
  if (method == nullptr) {
    if (reply != nullptr) reply(callId, nullptr, "missing method name", user);
    return;
  }
  std::string error;
  const fp::Json args = parseArgs(argsJson, &error);
  if (!error.empty()) {
    if (reply != nullptr) reply(callId, nullptr, error.c_str(), user);
    return;
  }

  // The reply may arrive on a core worker thread (async methods), so the
  // context lives on the heap and is released exactly once inside the
  // completion. The host copies the strings it needs during the callback.
  struct CallContext {
    uint64_t callId;
    fp_reply_cb reply;
    void* user;
  };
  auto* context = new CallContext{callId, reply, user};
  const bool dispatched = fp::Core::instance().invoke(
      method, args,
      [context](fp::Json result, std::string failure) {
        if (!failure.empty()) {
          if (context->reply != nullptr) {
            context->reply(context->callId, nullptr, failure.c_str(), context->user);
          }
        } else {
          const std::string json = result.dump();
          if (context->reply != nullptr) {
            context->reply(context->callId, json.c_str(), nullptr, context->user);
          }
        }
        delete context;
      },
      &error);
  if (!dispatched) {
    g_lastError = error;
    if (reply != nullptr) reply(callId, nullptr, error.c_str(), user);
    delete context;
  }
}

void fp_core_set_event_sink(fp_event_cb event, void* user) {
  g_eventSink = event;
  g_eventUser = user;
  fp::Core::instance().setEventSink([event, user](const std::string& channel,
                                                 const fp::Json& payload) {
    if (event == nullptr) return;
    const std::string json = payload.dump();
    event(channel.c_str(), json.c_str(), user);
  });
}

void fp_core_add_trusted_scan_root(const char* root) {
  fp::Core::instance().addTrustedScanRoot(root != nullptr ? root : "");
}

int fp_core_is_path_in_library(const char* path) {
  return fp::Core::instance().isPathInLibrary(path != nullptr ? path : "") ? 1 : 0;
}

int fp_core_is_audio_path(const char* path) {
  return fp::Core::instance().isAudioPath(path != nullptr ? path : "") ? 1 : 0;
}

void fp_core_set_host_services(const fp_host_services* services) {
  fp::host::install(services);
}

void fp_core_diagnostic(const char* message) {
  fp::Core::instance().diagnosticLog(message != nullptr ? message : "");
}

int fp_core_decode_text(const char* bytes, size_t len, char* out, size_t out_cap) {
  if (bytes == nullptr || out == nullptr || out_cap == 0) return -1;
  std::string utf8;
  if (!fp::host::decodeText(std::string(bytes, len), &utf8)) return -1;
  if (!copyInto(out, out_cap, utf8)) {
    g_lastError = std::string("fp_core_decode_text:") + kOutputTooSmall;
    return -1;
  }
  return static_cast<int>(utf8.size());
}

int fp_core_invoke_sync(const char* method, const char* argsJson, char* outJson,
                        size_t outCap) {
  if (method == nullptr || outJson == nullptr || outCap == 0) return 0;
  std::string error;
  const fp::Json args = parseArgs(argsJson, &error);
  if (!error.empty()) {
    g_lastError = error;
    return 0;
  }

  // The completion may run on a core worker after this function has returned
  // (async methods). Capturing an ordinary local by reference would leave the
  // worker writing through a dangling stack pointer (stack-use-after-return),
  // so the callback owns a shared state that outlives this stack frame. If the
  // call really is asynchronous we return "unknown" (0) and the state dies with
  // whichever side releases last; the callback may still fire harmlessly.
  struct SyncState {
    std::mutex mutex;
    bool completed = false;
    fp::Json result;
    std::string error;
  };
  auto state = std::make_shared<SyncState>();
  const bool dispatched = fp::Core::instance().invoke(
      method, args,
      [state](fp::Json value, std::string failure) {
        std::lock_guard<std::mutex> lock(state->mutex);
        state->result = std::move(value);
        state->error = std::move(failure);
        state->completed = true;
      },
      &error);
  if (!dispatched) {
    g_lastError = error;
    return 0;
  }

  fp::Json result;
  std::string failure;
  bool completed = false;
  {
    std::lock_guard<std::mutex> lock(state->mutex);
    completed = state->completed;
    if (completed) {
      result = std::move(state->result);
      failure = std::move(state->error);
    }
  }
  if (!completed) return 0;  // asynchronous: the reply arrives after we return
  if (!failure.empty()) {
    g_lastError = failure;
    return 0;
  }
  const std::string json = result.dump();
  if (!copyInto(outJson, outCap, json)) {
    g_lastError = std::string("fp_core_invoke_sync(") + method + "):" + kOutputTooSmall;
    return 0;
  }
  return 1;
}

void fp_core_set_library_dir(const char* libraryDir) {
  std::string error;
  if (!fp::Core::instance().setLibraryDir(libraryDir != nullptr ? libraryDir : "", &error)) {
    g_lastError = error;
  }
}

int fp_core_last_error(char* buf, int buflen) {
  if (buflen <= 0) return 0;
  // Semantics kept: the return value is the message length actually exposed
  // (the truncated length when it does not fit). The stored error is never
  // replaced here — the caller is in the middle of reading it.
  const size_t limit = static_cast<size_t>(buflen - 1);
  copyInto(buf, static_cast<size_t>(buflen), g_lastError);
  return static_cast<int>(std::min(g_lastError.size(), limit));
}

}  // extern "C"
