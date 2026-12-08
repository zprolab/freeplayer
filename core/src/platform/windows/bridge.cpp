#include "bridge.hpp"

#include <windows.h>
#include <shellapi.h>

#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <string>
#include <vector>

#include "app.hpp"
#include "fp/core.h"
#include "fp/json.hpp"
#include "win_util.hpp"
#include "webview_window.hpp"

namespace fp {
namespace win {
namespace {

using Json = fp::Json;

std::string jsonValue(const Json& value) { return value.dump(); }

void replyJson(const std::shared_ptr<WebViewState>& target, uint64_t id,
               const std::string& json) {
  if (!target) return;
  target->postJson("{\"id\":" + std::to_string(id) + ",\"json\":" + json + "}");
}

void replyError(const std::shared_ptr<WebViewState>& target, uint64_t id,
                const std::string& error) {
  if (!target) return;
  target->postJson("{\"id\":" + std::to_string(id) +
                   ",\"error\":" + Json::string(error).dump() + "}");
}

bool coreSync(const std::string& method, const std::string& argsJson,
              std::string* out) {
  return App::instance().coreSync(method, argsJson, out);
}

Json coreSyncJson(const std::string& method, const std::string& argsJson) {
  std::string text;
  if (!coreSync(method, argsJson, &text)) return Json();
  return Json::parse(text);
}

// ── core reply trampoline ──────────────────────────────────────────────────

struct ReplyBox {
  std::shared_ptr<WebViewState> target;
  uint64_t id = 0;
};

void coreReplyTrampoline(uint64_t /*callId*/, const char* json, const char* error,
                         void* user) {
  auto* box = static_cast<ReplyBox*>(user);
  const std::string jsonText = json != nullptr ? json : std::string();
  const std::string errorText = error != nullptr ? error : std::string();
  PostToUi([box, jsonText, errorText] {
    if (box->target && box->target->alive) {
      if (!errorText.empty()) {
        replyError(box->target, box->id, errorText);
      } else {
        replyJson(box->target, box->id, jsonText.empty() ? "null" : jsonText);
      }
    }
    delete box;
  });
}

void invokeCore(const std::shared_ptr<WebViewState>& target, uint64_t id,
                const std::string& method, const Json& args) {
  auto* box = new ReplyBox{target, id};
  const std::string argsJson = args.isArray() ? args.dump() : std::string("[]");
  fp_core_invoke(method.c_str(), argsJson.c_str(), id, coreReplyTrampoline, box);
}

// ── frameless main-window chrome ───────────────────────────────────────────

/// Start the native move loop for the frameless main window. Consecutive
/// mousedowns at (almost) the same point within the double-click time mean a
/// double-click on the custom title area, which toggles maximize.
void beginWindowDrag(HWND hwnd) {
  if (hwnd == nullptr) return;
  POINT point{};
  if (!GetCursorPos(&point)) return;
  static HWND lastHwnd = nullptr;
  static DWORD lastTick = 0;
  static POINT lastPoint{};
  const DWORD now = static_cast<DWORD>(GetTickCount64());
  const int doubleClickX = GetSystemMetrics(SM_CXDOUBLECLK);
  const int doubleClickY = GetSystemMetrics(SM_CYDOUBLECLK);
  const int dx = point.x > lastPoint.x ? point.x - lastPoint.x : lastPoint.x - point.x;
  const int dy = point.y > lastPoint.y ? point.y - lastPoint.y : lastPoint.y - point.y;
  if (hwnd == lastHwnd && now - lastTick <= GetDoubleClickTime() &&
      dx <= doubleClickX / 2 && dy <= doubleClickY / 2) {
    lastHwnd = nullptr;
    lastTick = 0;
    ShowWindow(hwnd, IsZoomed(hwnd) ? SW_RESTORE : SW_MAXIMIZE);
    return;
  }
  lastHwnd = hwnd;
  lastTick = now;
  lastPoint = point;
  ReleaseCapture();
  SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, MAKELPARAM(point.x, point.y));
}

/// Right-click on the custom title area: show the native system menu at the
/// cursor and forward the chosen command.
void showWindowSystemMenu(HWND hwnd) {
  if (hwnd == nullptr) return;
  HMENU menu = GetSystemMenu(hwnd, FALSE);
  if (menu == nullptr) return;
  POINT point{};
  if (!GetCursorPos(&point)) return;
  SetForegroundWindow(hwnd);
  const int command = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON,
                                     point.x, point.y, 0, hwnd, nullptr);
  if (command != 0) {
    PostMessageW(hwnd, WM_SYSCOMMAND, static_cast<WPARAM>(command), 0);
  }
}

std::string trackAudioPath(int64_t trackId) {
  const Json row =
      coreSyncJson("getTrack", "[" + std::to_string(trackId) + "]");
  if (!row.isObject()) return std::string();
  return row.getString("file_path");
}

void handleImportDialog(const std::shared_ptr<WebViewState>& target, uint64_t id) {
  App& app = App::instance();
  std::string directory;
  if (!app.pickFolder(L"Select directory containing music files",
                      /*allowCreate=*/false, &directory)) {
    replyJson(target, id, R"({"canceled":true})");
    return;
  }
  fp_core_add_trusted_scan_root(directory.c_str());
  Json reply = Json::object();
  reply.set("canceled", Json::boolean(false));
  reply.set("sourceDir", Json::string(directory));
  const std::string library = app.libraryDir();
  reply.set("libraryDir", library.empty() ? Json() : Json::string(library));
  replyJson(target, id, jsonValue(reply));
}

void handleSelectLibraryDir(const std::shared_ptr<WebViewState>& target,
                            uint64_t id) {
  App& app = App::instance();
  std::string directory;
  if (!app.pickFolder(L"Select Library Directory", /*allowCreate=*/true,
                      &directory)) {
    replyJson(target, id, R"({"canceled":true})");
    return;
  }
  // The core persists library_dir and moves its tracks connection to
  // <library>/tracks.db; there is no second connection to repoint.
  fp_core_set_library_dir(directory.c_str());
  Json reply = Json::object();
  reply.set("canceled", Json::boolean(false));
  reply.set("path", Json::string(directory));
  reply.set("libraryDir", Json::string(directory));
  replyJson(target, id, jsonValue(reply));
}

void handleUploadLrc(const std::shared_ptr<WebViewState>& target, uint64_t id,
                     const Json& args) {
  App& app = App::instance();
  const int64_t trackId = args.size() > 0 ? args.at(0).asInt64(0) : 0;
  const std::string audioPath = trackAudioPath(trackId);
  if (audioPath.empty()) {
    replyJson(target, id, R"({"error":"Track not found"})");
    return;
  }
  std::string chosen;
  if (!app.pickOpenFile(L"Select LRC Lyrics File",
                        L"Lyrics (*.lrc;*.txt)\0*.lrc;*.txt\0All files\0*.*\0\0",
                        "lrc", &chosen)) {
    replyJson(target, id, R"({"canceled":true})");
    return;
  }
  // Copy the chosen file next to the audio; the current path grammar comes from
  // the core, so build the target with the host's separator.
  const size_t slash = audioPath.find_last_of("/\\");
  const std::string directory =
      slash == std::string::npos ? std::string() : audioPath.substr(0, slash);
  const size_t chosenSlash = chosen.find_last_of("/\\");
  const std::string fileName =
      chosenSlash == std::string::npos ? chosen : chosen.substr(chosenSlash + 1);
  const std::string targetPath =
      directory.empty() ? fileName : directory + "\\" + fileName;
  if (win::fileExists(targetPath)) {
    replyJson(target, id, R"({"success":false,"error":"A lyrics file with that name already exists"})");
    return;
  }
  if (fp_core_is_path_in_library(targetPath.c_str()) == 0) {
    replyJson(target, id, R"({"success":false,"error":"target outside library"})");
    return;
  }
  std::error_code ec;
  std::filesystem::copy_file(std::filesystem::path(win::widen(chosen)),
                             std::filesystem::path(win::widen(targetPath)),
                             std::filesystem::copy_options::overwrite_existing, ec);
  if (ec) {
    Json reply = Json::object();
    reply.set("success", Json::boolean(false));
    reply.set("error", Json::string("read failed: " + ec.message()));
    replyJson(target, id, jsonValue(reply));
    return;
  }
  Json setArgs = Json::object();
  setArgs.set("trackId", Json::integer(trackId));
  setArgs.set("lrcPath", Json::string(targetPath));
  std::string ignored;
  coreSync("setLrc", "[" + setArgs.dump() + "]", &ignored);

  // Decode through the core's host text decoder so the reply is UTF-8 whatever
  // the file's encoding chain resolves to.
  std::vector<char> raw;
  {
    std::ifstream in(std::filesystem::path(win::widen(targetPath)), std::ios::binary);
    raw.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
  }
  std::vector<char> decoded(raw.size() * 4 + 64, 0);
  const int written =
      raw.empty() ? 0
                  : fp_core_decode_text(raw.data(), raw.size(), decoded.data(),
                                        decoded.size());
  Json reply = Json::object();
  reply.set("success", Json::boolean(true));
  reply.set("path", Json::string(targetPath));
  reply.set("content",
            Json::string(written > 0 ? std::string(decoded.data(),
                                                   static_cast<size_t>(written))
                                     : std::string()));
  replyJson(target, id, jsonValue(reply));
}

void handleResetDatabase(const std::shared_ptr<WebViewState>& target, uint64_t id) {
  App& app = App::instance();
  const bool confirmed = app.confirm(
      L"Reset Database",
      L"This will permanently delete all tracks, playlists, listening history, "
      L"and settings. This cannot be undone.");
  if (!confirmed) {
    replyJson(target, id, "false");
    return;
  }
  std::string ignored;
  const bool ok = coreSync("resetDatabaseData", "[]", &ignored);
  replyJson(target, id, ok ? "true" : "false");
}

void handleGetLoginItemSettings(const std::shared_ptr<WebViewState>& target,
                                uint64_t id) {
  App& app = App::instance();
  Json reply = Json::object();
  reply.set("openAtLogin", Json::boolean(app.loginItemEnabled()));
  reply.set("openAsHidden", Json::boolean(app.settingBool("start_hidden", false)));
  replyJson(target, id, jsonValue(reply));
}

void handleSetLoginItemSettings(const std::shared_ptr<WebViewState>& target,
                                uint64_t id, const Json& args) {
  App& app = App::instance();
  const Json payload = args.size() > 0 && args.at(0).isObject() ? args.at(0) : Json::object();
  if (payload.has("openAsHidden")) {
    app.setSettingString("start_hidden",
                         payload.getBool("openAsHidden", false) ? "1" : "0");
  }
  const bool ok = app.setLoginItem(payload.getBool("openAtLogin", false));
  Json reply = Json::object();
  reply.set("ok", Json::boolean(ok));
  replyJson(target, id, jsonValue(reply));
}

// Returns true when the method was a platform method (reply already sent or in
// flight); false lets the caller reject the unknown name.
bool dispatchPlatform(const std::shared_ptr<WebViewState>& target, uint64_t id,
                      const std::string& method, const Json& args) {
  App& app = App::instance();
  if (method == "__ready") {
    replyJson(target, id, "null");
    return true;
  }
  if (method == "__windowControl") {
    // Caption buttons injected into the main window (frameless shell).
    const std::string action =
        args.size() > 0 && args.at(0).isString() ? args.at(0).asString() : std::string();
    HWND hwnd = target ? target->hwnd : nullptr;
    if (hwnd != nullptr) {
      if (action == "minimize") {
        ShowWindow(hwnd, SW_MINIMIZE);
      } else if (action == "maximize") {
        ShowWindow(hwnd, IsZoomed(hwnd) ? SW_RESTORE : SW_MAXIMIZE);
      } else if (action == "restore") {
        ShowWindow(hwnd, SW_RESTORE);
      } else if (action == "close") {
        PostMessageW(hwnd, WM_CLOSE, 0, 0);
      }
    }
    replyJson(target, id, "null");
    return true;
  }
  if (method == "__console") {
    // Host console hook: page errors/warnings forwarded for the dev console. No
    // reply is needed (the shim sends id 0 and does not track it).
    std::string text;
    for (const auto& item : args.elements()) {
      if (!text.empty()) text += " ";
      text += item.isString() ? item.asString() : item.dump();
    }
    std::fprintf(stderr, "[page] %s\n", text.c_str());
    return true;
  }
  if (method == "__dragStart") {
    if (target && target->hwnd != nullptr) beginWindowDrag(target->hwnd);
    replyJson(target, id, "null");
    return true;
  }
  if (method == "__systemMenu") {
    if (target && target->hwnd != nullptr) showWindowSystemMenu(target->hwnd);
    replyJson(target, id, "null");
    return true;
  }
  if (method == "getPlatform") {
    replyJson(target, id, "\"windows\"");
    return true;
  }
  if (method == "importDialog") {
    handleImportDialog(target, id);
    return true;
  }
  if (method == "selectLibraryDir") {
    handleSelectLibraryDir(target, id);
    return true;
  }
  if (method == "uploadLrc") {
    handleUploadLrc(target, id, args);
    return true;
  }
  if (method == "resetDatabase") {
    handleResetDatabase(target, id);
    return true;
  }
  if (method == "openEqWindow") {
    app.openEqWindow();
    replyJson(target, id, "true");
    return true;
  }
  if (method == "finishOnboarding") {
    app.finishOnboarding();
    replyJson(target, id, "true");
    return true;
  }
  if (method == "setAppearance") {
    const Json payload = args.size() > 0 && args.at(0).isObject() ? args.at(0) : Json::object();
    app.applyAppearance(payload.getBool("dark", true));
    replyJson(target, id, "true");
    return true;
  }
  if (method == "sendPlaybackState") {
    const Json payload = args.size() > 0 && args.at(0).isObject() ? args.at(0) : Json::object();
    app.setTrayPlaying(payload.getBool("isPlaying", false));
    replyJson(target, id, "null");
    return true;
  }
  if (method == "getLoginItemSettings") {
    handleGetLoginItemSettings(target, id);
    return true;
  }
  if (method == "setLoginItemSettings") {
    handleSetLoginItemSettings(target, id, args);
    return true;
  }
  if (method == "openPluginsDir") {
    std::string error;
    win::ensureDirectory(app.pluginsDir(), &error);
    ShellExecuteW(nullptr, L"open", win::widen(app.pluginsDir()).c_str(), nullptr,
                  nullptr, SW_SHOWNORMAL);
    replyJson(target, id, "true");
    return true;
  }
  return false;
}

}  // namespace

void HandleBridgeMessage(const std::shared_ptr<WebViewState>& target,
                         const std::string& json) {
  if (!target || !target->alive) return;
  std::string parseError;
  const Json payload = Json::parse(json, &parseError);
  if (!parseError.empty() || !payload.isObject()) return;
  const uint64_t id = static_cast<uint64_t>(payload.getInt64("id", 0));
  const std::string method = payload.getString("method");
  const Json args = payload.has("args") ? payload["args"] : Json::array();
  if (method.empty()) {
    if (id != 0) replyError(target, id, "missing method name");
    return;
  }

  // Core-owned methods win over the host table, exactly like the Swift bridge:
  // the core can add/remove a method without the host re-registering anything.
  if (fp_core_has_method(method.c_str()) != 0) {
    invokeCore(target, id, method, args);
    return;
  }
  if (dispatchPlatform(target, id, method, args)) return;
  if (id != 0) replyError(target, id, "not implemented: " + method);
}

namespace {

void coreEventTrampoline(const char* channel, const char* json, void* /*user*/) {
  if (channel == nullptr) return;
  const std::string channelText(channel);
  const std::string jsonText = json != nullptr ? json : std::string("null");
  PostToUi([channelText, jsonText] {
    App::instance().deliverCoreEvent(channelText, jsonText);
  });
}

}  // namespace

void InstallCoreEventSink() {
  fp_core_set_event_sink(&coreEventTrampoline, nullptr);
}

}  // namespace win
}  // namespace fp
