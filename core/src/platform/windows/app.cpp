#include "app.hpp"

#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <shlwapi.h>
#include <wincodec.h>
#include <wrl/client.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <sstream>
#include <string>
#include <vector>

#include "bridge.hpp"
#include "fp/core.h"
#include "fp/json.hpp"
#include "host_services.hpp"
#include "http_server.hpp"
#include "web_router.hpp"
#include "webview_window.hpp"
#include "win_util.hpp"

using Microsoft::WRL::ComPtr;

namespace fp {
namespace win {
namespace {

constexpr UINT kTrayCallbackMessage = WM_APP + 10;
constexpr UINT kShowMainMessage = WM_APP + 2;
constexpr UINT kSecondInstanceMessage = WM_APP + 3;
constexpr UINT kSmokeTimerId = 0xF0;
constexpr int kHotkeyPlayPause = 1;
constexpr int kHotkeyNext = 2;
constexpr int kHotkeyPrevious = 3;

constexpr int kMenuShow = 1000;
constexpr int kMenuPlayPause = 1001;
constexpr int kMenuNext = 1002;
constexpr int kMenuPrevious = 1003;
constexpr int kMenuQuit = 1004;

std::string lastCoreError() {
  std::vector<char> buffer(2048, 0);
  fp_core_last_error(buffer.data(), static_cast<int>(buffer.size()));
  return std::string(buffer.data());
}

std::string runKeyPath() {
  return "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
}

bool pathHasIndex(const std::string& root) {
  return win::fileExists(root + "\\index.html") ||
         win::fileExists(root + "/index.html");
}

/// First existing web bundle: explicit flag, env override, exe-dir/web (bundled
/// layout), then ../dist and ./dist (a plain `pnpm build` in the repo root).
std::string findWebRoot(const StartupOptions& options) {
  std::vector<std::string> candidates;
  if (!options.webRoot.empty()) candidates.push_back(options.webRoot);
  const std::string env = win::environment("FP_WEB_ROOT");
  if (!env.empty()) candidates.push_back(env);
  const std::string exeDir = win::executableDirectory();
  candidates.push_back(exeDir + "\\web");
  candidates.push_back(exeDir + "\\..\\dist");
  candidates.push_back(std::filesystem::current_path().string() + "\\dist");
  for (const auto& candidate : candidates) {
    if (pathHasIndex(candidate)) return candidate;
  }
  return std::string();
}

bool probeSymlinkAbility(const std::string& directory) {
  // The import pipeline advertises symlink mode only when the process can
  // actually create links (admin or Developer Mode); copy-only otherwise.
  const std::string target = directory + "\\.symlink-target";
  const std::string link = directory + "\\.symlink-probe";
  {
    std::ofstream out(std::filesystem::path(win::widen(target)),
                      std::ios::binary | std::ios::trunc);
    if (!out) return false;
    out << "probe";
  }
  const bool ok =
      CreateSymbolicLinkW(win::widen(link).c_str(), win::widen(target).c_str(),
                          SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE) != 0;
  std::error_code ignored;
  std::filesystem::remove(std::filesystem::path(win::widen(link)), ignored);
  std::filesystem::remove(std::filesystem::path(win::widen(target)), ignored);
  return ok;
}

const wchar_t* trayIconName() { return L"FreePlayer"; }

std::string exePathUtf8() {
  std::vector<wchar_t> buffer(MAX_PATH);
  for (;;) {
    const DWORD length =
        GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (length == 0) return std::string();
    if (length < buffer.size() - 1) return win::narrow(std::wstring(buffer.data(), length));
    buffer.resize(buffer.size() * 2);
  }
}

}  // namespace

App& App::instance() {
  static App app;
  return app;
}

bool App::initialize(HINSTANCE instance, StartupOptions options) {
  instance_ = instance;
  options_ = std::move(options);
  if (options_.dev == false) {
    // A dev binary is anything that did not come from a packaged web folder
    // next to the exe; inspect/devtools then stay available.
    options_.dev = !win::environment("FP_INSPECT").empty() ||
                   !win::environment("FP_DEV").empty();
  }

  std::string error;
  if (!resolvePaths(&error)) {
    showError(L"FreePlayer", win::widen(error));
    return false;
  }

  server_ = std::make_unique<LoopbackServer>(0);
  if (!server_->valid()) {
    showError(L"FreePlayer",
              win::widen("Could not start the local UI server: " + server_->lastError()));
    return false;
  }
  http_origin_ = "http://127.0.0.1:" + std::to_string(server_->port());
  router_ = std::make_unique<WebRouter>(web_root_, win::randomHex(16), server_->port());
  base_url_ = router_->baseUrl();
  LoopbackServer* server = server_.get();
  WebRouter* router = router_.get();
  server->start([router](const HttpRequest& request, HttpResponse* response) {
    router->handle(request, response);
  });
  if (!options_.url.empty()) {
    // Dev: load the Vite/HTTP dev server instead of the loopback bundle. The
    // bridge is still chrome.webview (the shim detects the transport), and the
    // media base stays on the loopback origin.
    dev_url_ = options_.url;
  }

  if (!startCore(&error)) {
    showError(L"FreePlayer", win::widen(error));
    return false;
  }

  main_window_ = std::make_unique<WebViewWindow>(
      WindowKind::Main, L"FreePlayer", 1280, 820, 960, 600);
  wireMainWindow();
  const bool hideOnLaunch = options_.hidden;
  if (!main_window_->create(instance, hideOnLaunch)) {
    showError(L"FreePlayer", L"Could not create the FreePlayer window.");
    return false;
  }
  win::SetUiWindow(main_window_->hwnd());

  ensureTray();
  registerMediaKeys();

  if (options_.smokeSeconds > 0) {
    SetTimer(main_window_->hwnd(), kSmokeTimerId,
             static_cast<UINT>(options_.smokeSeconds) * 1000, nullptr);
  }
  initialized_ = true;
  return true;
}

bool App::resolvePaths(std::string* error) {
  const std::string overrideDir = !options_.appSupport.empty()
                                      ? options_.appSupport
                                      : win::environment("FP_APPSUPPORT");
  app_support_ = !overrideDir.empty() ? overrideDir : win::localAppDataPath("FreePlayer");
  if (app_support_.empty()) {
    app_support_ = win::executableDirectory() + "\\FreePlayerData";
  }
  if (!win::ensureDirectory(app_support_, error)) return false;
  config_db_ = options_.configDb.empty()
                   ? app_support_ + "\\freeplayer.db"
                   : options_.configDb;
  plugins_dir_ =
      options_.pluginsDir.empty() ? app_support_ + "\\plugins" : options_.pluginsDir;
  diagnostics_dir_ = app_support_ + "\\diagnostics";
  if (!win::ensureDirectory(diagnostics_dir_, error)) return false;
  if (!win::ensureDirectory(plugins_dir_, error)) return false;

  web_root_ = findWebRoot(options_);
  if (web_root_.empty()) {
    if (error != nullptr) {
      *error =
          "No web bundle found. Build it with `pnpm build`, then either place it "
          "next to FreePlayer.exe (web\\index.html) or pass --web-root <dir>.";
    }
    return false;
  }
  return true;
}

bool App::startCore(std::string* error) {
  const bool canSymlink = probeSymlinkAbility(app_support_);
  fp::Json config = fp::Json::object();
  config.set("config_db", fp::Json::string(config_db_));
  config.set("platform", fp::Json::string("windows"));
  config.set("app_support", fp::Json::string(app_support_));
  config.set("diagnostics_dir", fp::Json::string(diagnostics_dir_));
  config.set("plugins_dir", fp::Json::string(plugins_dir_));
  config.set("verbose", fp::Json::boolean(options_.verbose ||
                                          !win::environment("FP_VERBOSE").empty()));
  fp::Json modes = fp::Json::array();
  modes.push(fp::Json::string("copy"));
  if (canSymlink) modes.push(fp::Json::string("symlink"));
  config.set("allowed_import_modes", std::move(modes));
  const std::string libraryOverride = win::environment("FP_LIBRARY");
  if (!libraryOverride.empty()) {
    config.set("library_dir", fp::Json::string(libraryOverride));
  }

  const int rc = fp_core_start(config.dump().c_str());
  if (rc != 0) {
    if (error != nullptr) *error = "The core failed to start: " + lastCoreError();
    return false;
  }
  core_started_ = true;
  InstallHostServices();
  InstallCoreEventSink();

  // Adopt the library directory the user picked on a previous run (the same
  // post-start step AppDelegate performs on macOS).
  std::string setupText;
  if (coreSync("isSetup", "[]", &setupText)) {
    const fp::Json state = fp::Json::parse(setupText);
    if (state.isObject()) {
      const std::string libraryDirValue = state.getString("libraryDir");
      if (!libraryDirValue.empty()) {
        fp_core_set_library_dir(libraryDirValue.c_str());
        onboarding_ = false;
      } else {
        onboarding_ = true;
      }
    }
  }
  if (onboarding_ && !libraryOverride.empty()) {
    // A dev/test launch with an explicit library: persist it the same way the
    // folder picker does, so the renderer's isSetup agrees with the core.
    fp_core_set_library_dir(libraryOverride.c_str());
    onboarding_ = false;
  }
  tray_enabled_setting_ = settingBool("tray_enabled", true);
  return true;
}

void App::wireMainWindow() {
  main_window_->initialUrl = [this] { return initialMainUrl(); };
  main_window_->closeRequested = [this] { return requestMainClose(); };
  main_window_->messageHook = [this](UINT message, WPARAM wparam, LPARAM lparam,
                                     bool* handled) {
    return handleMainWindowMessage(message, wparam, lparam, handled);
  };
  main_window_->navigationCompleted = [this] {
    main_window_->focusWindow();
  };
}

std::string App::initialMainUrl() const {
  const std::string view = onboarding_ ? "?view=onboarding" : "";
  if (!dev_url_.empty()) {
    std::string url = dev_url_;
    if (!view.empty()) {
      url += (url.find('?') == std::string::npos ? "?" : "&");
      url += "view=onboarding";
    }
    return url;
  }
  return base_url_ + "/index.html" + view;
}

const std::string& App::baseUrl() const { return base_url_; }
const std::string& App::httpBase() const { return http_origin_; }

std::string App::webViewUserDataDir() const {
  return app_support_ + "\\WebView2";
}

std::string App::preludeScript() const {
  // The shim may only READ __FP_SHELL; this is the host-owned prelude the
  // devhost does the same way (platform id + same-origin media base).
  std::string script = "window.__FP_SHELL = { platformId: 'windows', mediaBase: '";
  script += base_url_ + "/media?path=' };";
  script += "window.__FP_WINDOWS = true;";
  return script;
}

bool App::isAllowedNavigation(int /*kind*/, const std::string& uri) const {
  if (uri == "about:blank") return true;
  if (!base_url_.empty() && uri.rfind(base_url_, 0) == 0) return true;
  if (!dev_url_.empty() && uri.rfind(dev_url_, 0) == 0) return true;
  return false;
}

void App::showMainWindow() {
  if (!main_window_) return;
  main_window_->showWindow(SW_SHOWNORMAL);
}

void App::hideMainWindow() {
  if (main_window_) main_window_->hideWindow();
}

void App::openEqWindow() {
  if (!main_window_) return;
  if (eq_window_) {
    eq_window_->showWindow(SW_SHOWNORMAL);
    eq_window_->focusWindow();
    return;
  }
  eq_window_ = std::make_unique<WebViewWindow>(
      WindowKind::Equalizer, L"Equalizer", 580, 340, 480, 300);
  eq_window_->initialUrl = [this] {
    if (!dev_url_.empty()) return dev_url_ + (dev_url_.find('?') == std::string::npos
                                                  ? "?view=eq"
                                                  : "&view=eq");
    return base_url_ + "/index.html?view=eq";
  };
  eq_window_->closeRequested = [this] {
    hideEqWindow();
    return false;
  };
  if (!eq_window_->create(instance_, false)) {
    eq_window_.reset();
    return;
  }
  eq_window_->showWindow(SW_SHOWNORMAL);
}

void App::hideEqWindow() {
  if (eq_window_) eq_window_->hideWindow();
}

void App::finishOnboarding() {
  onboarding_ = false;
  if (main_window_) {
    main_window_->navigate(base_url_ + "/index.html");
    main_window_->showWindow(SW_SHOWNORMAL);
    main_window_->focusWindow();
  }
}

void App::applyAppearance(bool dark) {
  if (main_window_) main_window_->setDarkFrame(dark);
  if (eq_window_) eq_window_->setDarkFrame(dark);
}

void App::broadcastScript(const std::string& script) {
  if (main_window_) main_window_->state()->executeScript(script);
  if (eq_window_) eq_window_->state()->executeScript(script);
}

void App::pushToRenderer(const std::string& js) {
  if (main_window_) main_window_->state()->executeScript(js);
  if (eq_window_) eq_window_->state()->executeScript(js);
}

bool App::requestMainClose() {
  if (quitting_) return true;
  if (trayEnabled()) {
    hideMainWindow();
    if (eq_window_) eq_window_->hideWindow();
    return false;
  }
  quit();
  return false;
}

bool App::trayEnabled() {
  return settingBool("tray_enabled", true);
}

// ── core helpers ────────────────────────────────────────────────────────────

bool App::coreSync(const std::string& method, const std::string& argsJson,
                   std::string* replyJson) {
  if (!core_started_) return false;
  std::vector<char> buffer(1024 * 1024, 0);
  if (fp_core_invoke_sync(method.c_str(), argsJson.c_str(), buffer.data(),
                          buffer.size()) == 0) {
    return false;
  }
  if (replyJson != nullptr) *replyJson = std::string(buffer.data());
  return true;
}

std::string App::settingString(const std::string& key) {
  std::string text;
  const std::string args = "[" + fp::Json::string(key).dump() + "]";
  if (!coreSync("getSetting", args, &text)) return std::string();
  const fp::Json value = fp::Json::parse(text);
  if (value.isString()) return value.asString();
  return std::string();
}

bool App::settingBool(const std::string& key, bool fallback) {
  const std::string value = settingString(key);
  if (value.empty()) return fallback;
  std::string lowered = value;
  for (char& c : lowered) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return lowered == "1" || lowered == "true" || lowered == "yes" || lowered == "on";
}

bool App::setSettingString(const std::string& key, const std::string& value) {
  fp::Json payload = fp::Json::object();
  payload.set("key", fp::Json::string(key));
  payload.set("value", fp::Json::string(value));
  std::string ignored;
  return coreSync("setSetting", "[" + payload.dump() + "]", &ignored);
}

std::string App::libraryDir() { return settingString("library_dir"); }

// ── dialogs ────────────────────────────────────────────────────────────────

bool App::pickFolder(const wchar_t* title, bool allowCreate, std::string* out) {
  ComPtr<IFileOpenDialog> dialog;
  if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&dialog))) ||
      !dialog) {
    return false;
  }
  FILEOPENDIALOGOPTIONS options = 0;
  dialog->GetOptions(&options);
  options |= FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR;
  if (allowCreate) {
    options &= ~static_cast<DWORD>(FOS_PATHMUSTEXIST);
  } else {
    options |= FOS_PATHMUSTEXIST;
  }
  dialog->SetOptions(options);
  if (title != nullptr) dialog->SetTitle(title);
  if (FAILED(dialog->Show(main_window_ ? main_window_->hwnd() : nullptr))) {
    return false;
  }
  ComPtr<IShellItem> item;
  if (FAILED(dialog->GetResult(&item)) || !item) return false;
  PWSTR path = nullptr;
  if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) || path == nullptr) {
    return false;
  }
  *out = win::narrow(path);
  CoTaskMemFree(path);
  return true;
}

bool App::pickOpenFile(const wchar_t* title, const wchar_t* filter,
                       const std::string& defaultExtension, std::string* out) {
  ComPtr<IFileOpenDialog> dialog;
  if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(&dialog))) ||
      !dialog) {
    return false;
  }
  FILEOPENDIALOGOPTIONS options = 0;
  dialog->GetOptions(&options);
  options |= FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR;
  dialog->SetOptions(options);
  if (title != nullptr) dialog->SetTitle(title);
  if (filter != nullptr) {
    // Parse "Name\0pattern\0Name\0pattern\0\0" into the COMDLG_FILTERSPEC array.
    std::vector<COMDLG_FILTERSPEC> specs;
    std::vector<std::wstring> names;
    const wchar_t* cursor = filter;
    while (*cursor != L'\0') {
      names.emplace_back(cursor);
      cursor += names.back().size() + 1;
      if (*cursor == L'\0') break;
      const std::wstring pattern(cursor);
      cursor += pattern.size() + 1;
      COMDLG_FILTERSPEC spec{};
      spec.pszName = names.back().c_str();
      spec.pszSpec = pattern.c_str();
      specs.push_back(spec);
    }
    if (!specs.empty()) dialog->SetFileTypes(static_cast<UINT>(specs.size()),
                                             specs.data());
  }
  if (!defaultExtension.empty()) {
    dialog->SetDefaultExtension(win::widen(defaultExtension).c_str());
  }
  if (FAILED(dialog->Show(main_window_ ? main_window_->hwnd() : nullptr))) {
    return false;
  }
  ComPtr<IShellItem> item;
  if (FAILED(dialog->GetResult(&item)) || !item) return false;
  PWSTR path = nullptr;
  if (FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) || path == nullptr) {
    return false;
  }
  *out = win::narrow(path);
  CoTaskMemFree(path);
  return true;
}

bool App::confirm(const std::wstring& title, const std::wstring& message) {
  return MessageBoxW(main_window_ ? main_window_->hwnd() : nullptr, message.c_str(),
                     title.c_str(), MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) ==
         IDYES;
}

void App::showError(const std::wstring& title, const std::wstring& message) {
  MessageBoxW(main_window_ ? main_window_->hwnd() : nullptr, message.c_str(),
              title.c_str(), MB_ICONERROR | MB_OK);
}

// ── login item (HKCU Run) ──────────────────────────────────────────────────

bool App::loginItemEnabled() {
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, win::widen(runKeyPath()).c_str(), 0,
                    KEY_READ, &key) != ERROR_SUCCESS) {
    return false;
  }
  wchar_t value[2048] = {0};
  DWORD size = sizeof(value);
  DWORD type = 0;
  const LONG rc = RegQueryValueExW(key, trayIconName(), nullptr, &type,
                                   reinterpret_cast<LPBYTE>(value), &size);
  RegCloseKey(key);
  if (rc != ERROR_SUCCESS || type != REG_SZ) return false;
  std::wstring command(value);
  const std::wstring exe = win::widen(exePathUtf8());
  return command.find(exe) != std::wstring::npos;
}

bool App::setLoginItem(bool enabled) {
  HKEY key = nullptr;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, win::widen(runKeyPath()).c_str(), 0,
                      nullptr, 0, KEY_SET_VALUE, nullptr, &key,
                      nullptr) != ERROR_SUCCESS) {
    return false;
  }
  LONG rc = ERROR_SUCCESS;
  if (enabled) {
    const std::wstring command = L"\"" + win::widen(exePathUtf8()) + L"\" --hidden";
    rc = RegSetValueExW(key, trayIconName(), 0, REG_SZ,
                        reinterpret_cast<const BYTE*>(command.c_str()),
                        static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
  } else {
    rc = RegDeleteValueW(key, trayIconName());
    if (rc == ERROR_FILE_NOT_FOUND) rc = ERROR_SUCCESS;
  }
  RegCloseKey(key);
  return rc == ERROR_SUCCESS;
}

// ── tray ───────────────────────────────────────────────────────────────────

namespace {

NOTIFYICONDATAW trayData(HWND hwnd) {
  NOTIFYICONDATAW data{};
  data.cbSize = sizeof(data);
  data.hWnd = hwnd;
  data.uID = 1;
  return data;
}

}  // namespace

void App::ensureTray() {
  if (!main_window_ || tray_icon_added_ || !trayEnabled()) return;
  NOTIFYICONDATAW data = trayData(main_window_->hwnd());
  data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  data.uCallbackMessage = kTrayCallbackMessage;
  data.hIcon = static_cast<HICON>(LoadImageW(
      instance_, MAKEINTRESOURCEW(1), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON),
      GetSystemMetrics(SM_CYSMICON), LR_SHARED));
  if (data.hIcon == nullptr) data.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
  wcscpy_s(data.szTip, trayIconName());
  if (Shell_NotifyIconW(NIM_ADD, &data)) {
    tray_icon_added_ = true;
    data.uVersion = NOTIFYICON_VERSION_4;
    Shell_NotifyIconW(NIM_SETVERSION, &data);
  }
}

void App::destroyTray() {
  if (!main_window_ || !tray_icon_added_) return;
  NOTIFYICONDATAW data = trayData(main_window_->hwnd());
  Shell_NotifyIconW(NIM_DELETE, &data);
  tray_icon_added_ = false;
}

void App::setTrayPlaying(bool playing) {
  tray_playing_ = playing;
  if (!main_window_ || !tray_icon_added_) return;
  NOTIFYICONDATAW data = trayData(main_window_->hwnd());
  data.uFlags = NIF_TIP;
  const std::wstring tip =
      std::wstring(trayIconName()) + (playing ? L" — Playing" : L"");
  wcsncpy_s(data.szTip, tip.c_str(), _TRUNCATE);
  Shell_NotifyIconW(NIM_MODIFY, &data);
}

void App::setTrayTrack(const std::string& title, const std::string& artist) {
  if (!main_window_ || !tray_icon_added_) return;
  std::wstring tip = trayIconName();
  if (!title.empty()) {
    tip += L" — ";
    tip += win::widen(title);
    if (!artist.empty()) {
      tip += L" · ";
      tip += win::widen(artist);
    }
  }
  NOTIFYICONDATAW data = trayData(main_window_->hwnd());
  data.uFlags = NIF_TIP;
  wcsncpy_s(data.szTip, tip.c_str(), _TRUNCATE);
  Shell_NotifyIconW(NIM_MODIFY, &data);
}

void App::updateTrayMenu() {}

void App::registerMediaKeys() {
  if (!main_window_) return;
  // Windows delivers media keys as global hotkeys; another app may own them, in
  // which case the renderer simply does not receive that action.
  RegisterHotKey(main_window_->hwnd(), kHotkeyPlayPause, MOD_NOREPEAT,
                 VK_MEDIA_PLAY_PAUSE);
  RegisterHotKey(main_window_->hwnd(), kHotkeyNext, MOD_NOREPEAT, VK_MEDIA_NEXT_TRACK);
  RegisterHotKey(main_window_->hwnd(), kHotkeyPrevious, MOD_NOREPEAT,
                 VK_MEDIA_PREV_TRACK);
}

void App::unregisterMediaKeys() {
  if (!main_window_) return;
  UnregisterHotKey(main_window_->hwnd(), kHotkeyPlayPause);
  UnregisterHotKey(main_window_->hwnd(), kHotkeyNext);
  UnregisterHotKey(main_window_->hwnd(), kHotkeyPrevious);
}

LRESULT App::handleMainWindowMessage(UINT message, WPARAM wparam, LPARAM lparam,
                                     bool* handled) {
  *handled = false;
  switch (message) {
    case kTrayCallbackMessage: {
      // NOTIFYICON_VERSION_4 packs the event in LOWORD(lParam) (and the icon id
      // in HIWORD); the legacy versions pass the plain message id, which is also
      // < 0x10000, so LOWORD is correct for both.
      const UINT event = LOWORD(lparam);
      if (event == WM_CONTEXTMENU || event == WM_RBUTTONUP) {
        POINT cursor{};
        GetCursorPos(&cursor);
        HMENU menu = CreatePopupMenu();
        AppendMenuW(menu, MF_STRING, kMenuShow,
                    (main_window_ && IsWindowVisible(main_window_->hwnd()))
                        ? L"Hide FreePlayer"
                        : L"Show FreePlayer");
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, kMenuPlayPause, L"Play / Pause");
        AppendMenuW(menu, MF_STRING, kMenuNext, L"Next Track");
        AppendMenuW(menu, MF_STRING, kMenuPrevious, L"Previous Track");
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, kMenuQuit, L"Quit FreePlayer");
        SetForegroundWindow(main_window_->hwnd());
        const UINT command = TrackPopupMenu(
            menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, cursor.x, cursor.y, 0,
            main_window_->hwnd(), nullptr);
        DestroyMenu(menu);
        PostMessageW(main_window_->hwnd(), WM_NULL, 0, 0);
        switch (command) {
          case kMenuShow:
            if (IsWindowVisible(main_window_->hwnd())) {
              hideMainWindow();
            } else {
              showMainWindow();
              main_window_->focusWindow();
            }
            break;
          case kMenuPlayPause:
            pushToRenderer("window.freeplayer._pushControl(\"playpause\")");
            break;
          case kMenuNext:
            pushToRenderer("window.freeplayer._pushControl(\"next\")");
            break;
          case kMenuPrevious:
            pushToRenderer("window.freeplayer._pushControl(\"previous\")");
            break;
          case kMenuQuit:
            quit();
            break;
          default:
            break;
        }
        *handled = true;
        return 0;
      }
      if (event == WM_LBUTTONDBLCLK || event == WM_LBUTTONUP ||
          event == NIN_SELECT || event == NIN_KEYSELECT) {
        showMainWindow();
        main_window_->focusWindow();
        *handled = true;
        return 0;
      }
      return 0;
    }
    case WM_HOTKEY: {
      if (wparam == kHotkeyPlayPause) {
        pushToRenderer("window.freeplayer._pushMediaKey(\"playpause\")");
      } else if (wparam == kHotkeyNext) {
        pushToRenderer("window.freeplayer._pushMediaKey(\"next\")");
      } else if (wparam == kHotkeyPrevious) {
        pushToRenderer("window.freeplayer._pushMediaKey(\"previous\")");
      }
      *handled = true;
      return 0;
    }
    case kShowMainMessage:
    case kSecondInstanceMessage:
      showMainWindow();
      if (main_window_) main_window_->focusWindow();
      *handled = true;
      return 0;
    case WM_TIMER:
      if (wparam == kSmokeTimerId) {
        KillTimer(main_window_->hwnd(), kSmokeTimerId);
        if (!options_.smokeScreenshot.empty()) {
          screenshotAndQuit();
        } else {
          quit();
        }
        *handled = true;
        return 0;
      }
      break;
    case WM_QUERYENDSESSION:
      *handled = true;
      return TRUE;
    case WM_ENDSESSION:
      if (wparam != 0) quit();
      *handled = true;
      return 0;
    default:
      break;
  }
  return 0;
}

// ── core events ────────────────────────────────────────────────────────────

void App::deliverCoreEvent(const std::string& channel, const std::string& json) {
  if (channel == "eq") {
    broadcastScript("window.freeplayer._pushEq(" + json + ")");
    return;
  }
  if (channel == "playback-control") {
    broadcastScript("window.freeplayer._pushControl(" + json + ")");
    return;
  }
  if (channel == "media-key") {
    broadcastScript("window.freeplayer._pushMediaKey(" + json + ")");
    return;
  }
  if (channel == "track-changed") {
    const fp::Json track = fp::Json::parse(json);
    if (track.isObject()) {
      setTrayTrack(track.getString("title"), track.getString("artist"));
    }
    return;
  }
  // Forward other channels to the same window slot the Apple host targets;
  // channel names are controlled by the core, but keep the splice safe anyway.
  bool safe = !channel.empty();
  for (char c : channel) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (!ok) safe = false;
  }
  if (safe) {
    broadcastScript("if (window.freeplayer && window.freeplayer." + channel +
                    ") window.freeplayer." + channel + "(" + json + ")");
  }
}

// ── smoke screenshot ───────────────────────────────────────────────────────

void App::screenshotAndQuit() {
  if (!main_window_ || options_.smokeScreenshot.empty()) {
    quit();
    return;
  }
  HWND hwnd = main_window_->hwnd();
  RECT rect{};
  GetWindowRect(hwnd, &rect);
  const int width = rect.right - rect.left;
  const int height = rect.bottom - rect.top;
  HDC screen = GetDC(nullptr);
  HDC memory = CreateCompatibleDC(screen);
  HBITMAP bitmap = CreateCompatibleBitmap(screen, width, height);
  HGDIOBJ old = SelectObject(memory, bitmap);
  const BOOL printed = PrintWindow(hwnd, memory, PW_RENDERFULLCONTENT);
  SelectObject(memory, old);
  ReleaseDC(nullptr, screen);
  DeleteDC(memory);
  if (printed) {
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    std::vector<unsigned char> pixels(static_cast<size_t>(width) * height * 4);
    HDC dc = GetDC(nullptr);
    GetDIBits(dc, bitmap, 0, static_cast<UINT>(height), pixels.data(), &info,
              DIB_RGB_COLORS);
    ReleaseDC(nullptr, dc);

    ComPtr<IWICImagingFactory> factory;
    if (SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr,
                                   CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory))) &&
        factory) {
      ComPtr<IWICBitmapEncoder> encoder;
      ComPtr<IStream> stream;
      const std::wstring path = win::widen(options_.smokeScreenshot);
      if (SUCCEEDED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr,
                                           &encoder)) &&
          encoder && SUCCEEDED(SHCreateStreamOnFileEx(
                         path.c_str(), STGM_CREATE | STGM_READWRITE | STGM_SHARE_DENY_WRITE,
                         FILE_ATTRIBUTE_NORMAL, TRUE, nullptr, &stream)) &&
          stream && SUCCEEDED(encoder->Initialize(stream.Get(),
                                                  WICBitmapEncoderNoCache))) {
        ComPtr<IWICBitmapFrameEncode> frame;
        if (SUCCEEDED(encoder->CreateNewFrame(&frame, nullptr)) && frame &&
            SUCCEEDED(frame->Initialize(nullptr)) &&
            SUCCEEDED(frame->SetSize(static_cast<UINT>(width),
                                     static_cast<UINT>(height)))) {
          WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
          frame->SetPixelFormat(&format);
          const UINT stride = static_cast<UINT>(width) * 4;
          frame->WritePixels(static_cast<UINT>(height), stride,
                             static_cast<UINT>(pixels.size()), pixels.data());
          frame->Commit();
          encoder->Commit();
        }
      }
    }
  }
  DeleteObject(bitmap);
  quit();
}

// ── lifecycle ──────────────────────────────────────────────────────────────

int App::run() {
  if (!initialized_) return 1;
  MSG message{};
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  shutdown();
  return static_cast<int>(message.wParam);
}

void App::quit() {
  if (quitting_) return;
  quitting_ = true;
  if (main_window_ && main_window_->hwnd() != nullptr) {
    PostMessageW(main_window_->hwnd(), WM_CLOSE, 0, 0);
  } else {
    PostQuitMessage(0);
  }
}

void App::shutdown() {
  if (!initialized_) return;
  initialized_ = false;
  quitting_ = true;
  if (server_) server_->stop();
  unregisterMediaKeys();
  destroyTray();
  if (core_started_) {
    fp_core_stop();
    core_started_ = false;
  }
  win::RunUiQueue();
  win::ClearUiQueue();
  win::SetUiWindow(nullptr);
  eq_window_.reset();
  main_window_.reset();
  router_.reset();
  server_.reset();
}

}  // namespace win
}  // namespace fp
