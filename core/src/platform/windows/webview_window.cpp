#include "webview_window.hpp"

#include <WebView2.h>
#include <WebView2EnvironmentOptions.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <windows.h>
#include <wrl/event.h>

#include <algorithm>
#include <cstdio>
#include <string>
#include <vector>

#include "app.hpp"
#include "bridge.hpp"
#include "win_util.hpp"

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace fp {
namespace win {

const wchar_t* const kMainWindowClass = L"FreePlayerMainWindow";
const wchar_t* const kEqWindowClass = L"FreePlayerEqWindow";

namespace {

void applyDarkFrame(HWND hwnd, bool dark) {
  const BOOL value = dark ? TRUE : FALSE;
  // 20 is DWMWA_USE_IMMERSIVE_DARK_MODE on Windows 11 / current Windows 10;
  // 19 was the pre-20H1 attribute number, still accepted by some builds.
  if (FAILED(DwmSetWindowAttribute(hwnd, 20, &value, sizeof(value)))) {
    DwmSetWindowAttribute(hwnd, 19, &value, sizeof(value));
  }
}

void centerOnPrimaryMonitor(HWND hwnd, int width, int height) {
  RECT work{};
  if (!SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0)) return;
  const int x = work.left + std::max(0L, ((work.right - work.left) - width) / 2);
  const int y = work.top + std::max(0L, ((work.bottom - work.top) - height) / 2);
  SetWindowPos(hwnd, nullptr, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
}

/// The window sizes below are logical (96-DPI) units, like the macOS frame in
/// points. A per-monitor-DPI-aware process receives physical pixels from Win32,
/// so scale once and clamp to the work area: on a 200% laptop the raw 1280 would
/// be a 640-CSS-pixel viewport and the renderer would switch to its mobile
/// layout.
void physicalWindowSize(int logicalWidth, int logicalHeight, int* width,
                        int* height) {
  const UINT dpi = GetDpiForSystem();
  const double scale = dpi == 0 ? 1.0 : static_cast<double>(dpi) / 96.0;
  RECT work{};
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
  const int workWidth = work.right - work.left;
  const int workHeight = work.bottom - work.top;
  *width = static_cast<int>(logicalWidth * scale);
  *height = static_cast<int>(logicalHeight * scale);
  if (workWidth > 0) *width = std::min(*width, workWidth);
  if (workHeight > 0) *height = std::min(*height, workHeight);
}

void showWebViewError(HWND owner, const std::string& message) {
  MessageBoxW(owner, widen(message + "\n\nInstall the Microsoft Edge WebView2 Runtime "
                                    "(https://go.microsoft.com/fwlink/p/?LinkId=2124703) "
                                    "and start FreePlayer again.").c_str(),
              L"FreePlayer", MB_ICONERROR | MB_OK);
}

// The Evergreen Bootstrapper is a ~2 MB online installer that downloads the
// correct (x64/ARM64) WebView2 Runtime. It is deliberately not bundled in the
// MSI: the runtime is large, updated by Microsoft, and most Windows 11 systems
// already have it.
constexpr wchar_t kWebView2BootstrapUrl[] =
    L"https://go.microsoft.com/fwlink/p/?LinkId=2124703";

bool hasWebView2Runtime() {
  // Microsoft's documented installer detection: the Evergreen Runtime (and the
  // per-user install) registers its version in the EdgeUpdate client key. Check
  // both registry views plus HKCU because the runtime may be x86/x64/ARM64 and
  // per-user or per-machine.
  constexpr wchar_t kClientGuid[] = L"{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
  const wchar_t* const clientNames[] = {
      L"SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\",
      L"SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\",
  };
  auto hasVersionValue = [](HKEY root, const std::wstring& subkey) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(root, subkey.c_str(), 0, KEY_READ, &key) != ERROR_SUCCESS) {
      return false;
    }
    wchar_t version[64]{};
    DWORD size = sizeof(version);
    DWORD type = 0;
    const LONG result = RegQueryValueExW(key, L"pv", nullptr, &type,
                                         reinterpret_cast<LPBYTE>(version), &size);
    RegCloseKey(key);
    return result == ERROR_SUCCESS && type == REG_SZ && size > 2 && version[0] != L'\0';
  };
  for (const wchar_t* prefix : clientNames) {
    const std::wstring subkey = std::wstring(prefix) + kClientGuid;
    if (hasVersionValue(HKEY_LOCAL_MACHINE, subkey)) return true;
    if (hasVersionValue(HKEY_CURRENT_USER, subkey)) return true;
  }

  // Loader fallback covers fixed-version runtimes that are not in EdgeUpdate.
  LPWSTR version = nullptr;
  const HRESULT hr = GetAvailableCoreWebView2BrowserVersionString(nullptr, &version);
  const bool present = SUCCEEDED(hr) && version != nullptr && version[0] != L'\0';
  if (version != nullptr) CoTaskMemFree(version);
  return present;
}

void promptWebView2Download(HWND owner) {
  const int answer = MessageBoxW(
      owner,
      L"FreePlayer needs the Microsoft Edge WebView2 Runtime, but it is not "
      L"installed on this PC.\n\n"
      L"Download and run Microsoft's official WebView2 installer now? "
      L"(about 2 MB; it downloads the runtime from Microsoft.)\n\n"
      L"After the runtime is installed, start FreePlayer again.",
      L"FreePlayer", MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND | MB_DEFBUTTON1);
  if (answer != IDYES) return;
  const HINSTANCE result = ShellExecuteW(owner, L"open", kWebView2BootstrapUrl,
                                         nullptr, nullptr, SW_SHOWNORMAL);
  if (reinterpret_cast<INT_PTR>(result) <= 32) {
    showWebViewError(owner, "Could not open the WebView2 download link.");
  }
}

// One environment for the whole process: multiple controllers (main + EQ) share
// it, and the user data folder is the per-user cache.
ComPtr<ICoreWebView2Environment>& environmentSlot() {
  static ComPtr<ICoreWebView2Environment> environment;
  return environment;
}

std::vector<std::function<void(ICoreWebView2Environment*)>>& environmentWaiters() {
  static std::vector<std::function<void(ICoreWebView2Environment*)>> waiters;
  return waiters;
}

bool& environmentPending() {
  static bool pending = false;
  return pending;
}

}  // namespace

void EnsureWebViewEnvironment(
    const std::string& userDataDir,
    std::function<void(ICoreWebView2Environment*)> ready) {
  if (environmentSlot()) {
    ready(environmentSlot().Get());
    return;
  }
  environmentWaiters().push_back(std::move(ready));
  if (environmentPending()) return;
  environmentPending() = true;

  auto options = Microsoft::WRL::Make<CoreWebView2EnvironmentOptions>();
  const HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(
      nullptr, widen(userDataDir).c_str(), options.Get(),
      Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
          [](HRESULT result, ICoreWebView2Environment* created) -> HRESULT {
            environmentPending() = false;
            if (SUCCEEDED(result) && created != nullptr) {
              environmentSlot() = created;
            }
            auto waiters = std::move(environmentWaiters());
            environmentWaiters().clear();
            for (auto& waiter : waiters) {
              waiter(environmentSlot().Get());
            }
            return S_OK;
          })
          .Get());
  if (FAILED(hr)) {
    environmentPending() = false;
    auto waiters = std::move(environmentWaiters());
    environmentWaiters().clear();
    std::fprintf(stderr, "[webview2] CreateCoreWebView2EnvironmentWithOptions: 0x%08lx\n",
                 static_cast<unsigned long>(hr));
    for (auto& waiter : waiters) waiter(nullptr);
  }
}

void WebViewState::postJson(const std::string& json) const {
  if (!alive || !webview) return;
  webview->PostWebMessageAsJson(widen(json).c_str());
}

void WebViewState::executeScript(const std::string& script) const {
  if (!alive || !webview) return;
  webview->ExecuteScript(widen(script).c_str(), nullptr);
}

WebViewWindow::WebViewWindow(WindowKind kind, std::wstring title, int width,
                             int height, int minWidth, int minHeight)
    : title_(std::move(title)),
      width_(width),
      height_(height),
      minWidth_(minWidth),
      minHeight_(minHeight) {
  state_ = std::make_shared<WebViewState>();
  state_->kind = kind;
}

WebViewWindow::~WebViewWindow() { destroy(); }

bool WebViewWindow::create(HINSTANCE instance, bool hidden) {
  instance_ = instance;
  hidden_ = hidden;
  const wchar_t* className =
      state_->kind == WindowKind::Equalizer ? kEqWindowClass : kMainWindowClass;

  static bool mainRegistered = false;
  static bool eqRegistered = false;
  bool& registered =
      state_->kind == WindowKind::Equalizer ? eqRegistered : mainRegistered;
  if (!registered) {
    WNDCLASSEXW windowClass{};
    windowClass.cbSize = sizeof(windowClass);
    windowClass.style = CS_HREDRAW | CS_VREDRAW;
    windowClass.lpfnWndProc = &WebViewWindow::WndProc;
    windowClass.hInstance = instance;
    windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    windowClass.hbrBackground = nullptr;  // WM_ERASEBKGND paints the frame color
    windowClass.lpszClassName = className;
    if (RegisterClassExW(&windowClass) == 0 &&
        GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
      std::fprintf(stderr, "[window] RegisterClassExW failed: %s\n",
                   errorText("RegisterClassExW").c_str());
      return false;
    }
    registered = true;
  }

  // The main window uses a frameless (but still resizable/maximizable) shell so
  // the web UI can draw its own title area. The injected chrome script adds the
  // min/max/close buttons and hands drag/right-click on the page's title regions
  // to the host, which starts the native move loop or shows the system menu. The
  // Equalizer stays a normal tool window with the system title bar.
  const bool custom_chrome = state_->kind == WindowKind::Main;
  const DWORD style = custom_chrome
                          ? (WS_POPUP | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX |
                             WS_SYSMENU)
                          : WS_OVERLAPPEDWINDOW;
  const DWORD exStyle = custom_chrome ? WS_EX_APPWINDOW : 0;
  state_->hwnd = CreateWindowExW(
      exStyle, className, title_.c_str(), style, CW_USEDEFAULT, CW_USEDEFAULT,
      width_, height_, nullptr, nullptr, instance, this);
  if (state_->hwnd == nullptr) {
    std::fprintf(stderr, "[window] CreateWindowExW failed: %s\n",
                 errorText("CreateWindowExW").c_str());
    return false;
  }
  int physicalWidth = width_;
  int physicalHeight = height_;
  physicalWindowSize(width_, height_, &physicalWidth, &physicalHeight);
  centerOnPrimaryMonitor(state_->hwnd, physicalWidth, physicalHeight);
  if (custom_chrome) {
    // Windows 11 rounded corners + no DWM border line: the custom chrome owns
    // the whole frame. Both attributes are ignored on older Windows.
    const DWORD cornerPreference = 2;  // DWMWCP_ROUND
    DwmSetWindowAttribute(state_->hwnd, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */,
                          &cornerPreference, sizeof(cornerPreference));
    const DWORD borderColor = 0xFFFFFFFE;  // DWMWA_COLOR_NONE
    DwmSetWindowAttribute(state_->hwnd, 34 /* DWMWA_BORDER_COLOR */, &borderColor,
                          sizeof(borderColor));
  }
  // IDI_APPICON is the generated tile icon (resource id 1 in app.rc).
  HICON icon = static_cast<HICON>(LoadImageW(instance_, MAKEINTRESOURCEW(1),
                                             IMAGE_ICON, 0, 0,
                                             LR_DEFAULTSIZE | LR_SHARED));
  if (icon == nullptr) icon = LoadIconW(nullptr, IDI_APPLICATION);
  SendMessageW(state_->hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(icon));
  SendMessageW(state_->hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(icon));
  setDarkFrame(true);
  if (!hidden_) {
    ShowWindow(state_->hwnd, SW_SHOW);
    UpdateWindow(state_->hwnd);
  }

  // Check the runtime before creating the WebView2 environment: when it is
  // missing, ask the user and offer Microsoft's online bootstrapper instead of
  // showing an empty window. The MSI/zip deliberately do not bundle WebView2.
  if (!hasWebView2Runtime()) {
    promptWebView2Download(state_->hwnd);
    App::instance().quit();
    return true;
  }

  // Start WebView2 once the HWND exists; navigation waits for the controller.
  const auto state = state_;
  const std::string userData = App::instance().webViewUserDataDir();
  EnsureWebViewEnvironment(userData, [this, state](ICoreWebView2Environment* env) {
    if (!state->alive) return;
    if (env == nullptr) {
      if (!hasWebView2Runtime()) {
        promptWebView2Download(state->hwnd);
      } else {
        showWebViewError(state->hwnd, "WebView2 is not available on this system.");
      }
      App::instance().quit();
      return;
    }
    installWebView(env);
  });
  return true;
}

void WebViewWindow::installWebView(ICoreWebView2Environment* environment) {
  if (environment == nullptr) return;
  const auto state = state_;
  const HWND hwnd = state->hwnd;
  const HRESULT hr = environment->CreateCoreWebView2Controller(
      hwnd, Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                [this, state](HRESULT result, ICoreWebView2Controller* controller)
                    -> HRESULT {
                  if (!state->alive) {
                    if (controller != nullptr) controller->Release();
                    return S_OK;
                  }
                  if (FAILED(result) || controller == nullptr) {
                    showWebViewError(state->hwnd,
                                     "Could not create the WebView2 controller.");
                    App::instance().quit();
                    return S_OK;
                  }
                  onControllerReady(controller);
                  return S_OK;
                })
                .Get());
  if (FAILED(hr)) {
    std::fprintf(stderr, "[webview2] CreateCoreWebView2Controller: 0x%08lx\n",
                 static_cast<unsigned long>(hr));
    showWebViewError(hwnd, "Could not create the WebView2 controller.");
  }
}

void WebViewWindow::onControllerReady(ICoreWebView2Controller* controller) {
  const auto state = state_;
  state->controller = controller;
  state->controller->get_CoreWebView2(&state->webview);
  if (!state->webview) return;

  resizeWebView();
  state->controller->put_IsVisible(TRUE);

  ComPtr<ICoreWebView2Settings> settings;
  if (SUCCEEDED(state->webview->get_Settings(&settings)) && settings) {
    const bool dev = App::instance().devMode();
    settings->put_AreDefaultContextMenusEnabled(dev ? TRUE : FALSE);
    settings->put_AreDevToolsEnabled(dev ? TRUE : FALSE);
    settings->put_IsStatusBarEnabled(FALSE);
    settings->put_AreHostObjectsAllowed(FALSE);
    settings->put_IsZoomControlEnabled(FALSE);
    settings->put_IsBuiltInErrorPageEnabled(TRUE);
    // The custom chrome implements caption drag/double-click/system-menu in the
    // injected script + host (see __dragStart/__systemMenu). WebView2's own
    // non-client-region support is left off: mixing both would start two move
    // loops, and the page's app-region CSS is inert without it.
  }

  // The prelude is host config (the shim may only READ __FP_SHELL); the shim is
  // the shared core/bridge/fp-shim.js bytes. Both are injected as a document-
  // start user script, which WebView2 executes before any page module script.
  // The console hook is host-only glue (the WebKit host installs its own), so a
  // rejection that leaves the renderer on a loading screen still names itself on
  // the launching console.
  static const char* const kConsoleHook =
      "(function(){function s(l,t){try{window.chrome.webview.postMessage({id:0,"
      "method:'__console',args:[l,String(t)]});}catch(e){}}"
      "['error','warn'].forEach(function(l){var o=console[l];console[l]=function(){"
      "o.apply(console,arguments);s(l,Array.prototype.map.call(arguments,String).join(' '));};});"
      "window.addEventListener('error',function(e){s('error',(e.message||'')+' @ '"
      "+(e.filename||'')+':'+(e.lineno||''));});"
      "window.addEventListener('unhandledrejection',function(e){var r=e.reason;"
      "s('error','unhandledrejection: '+String(r&&(r.stack||r.message)||r));});})();";
  // Main-window chrome: three Windows-style caption buttons over the page's own
  // top bar, plus the drag/right-click forwarding that makes that bar behave like
  // a real caption. Colors are inherited from the bar so the buttons follow the
  // light/dark UI without extra plumbing.
  static const char* const kWindowChromeScript = R"FPCSS(
(function () {
  if (window.__fpWindowChromeInstalled) return;
  window.__fpWindowChromeInstalled = true;
  function post(method, args) {
    try { window.chrome.webview.postMessage({ id: 0, method: method, args: args }); } catch (e) {}
  }
  var CSS = [
    '#fp-window-controls{position:fixed;top:0;right:0;height:40px;display:flex;align-items:stretch;z-index:2147483000;-webkit-app-region:no-drag;font-family:"Segoe UI",system-ui,sans-serif;}',
    '#fp-window-controls button{box-sizing:border-box;width:46px;height:40px;margin:0;padding:0;border:0;background:transparent;color:inherit;display:flex;align-items:center;justify-content:center;cursor:default;-webkit-app-region:no-drag;transition:background-color .1s;}',
    '#fp-window-controls button:hover{background:rgba(128,128,128,.18);}',
    '#fp-window-controls button:active{background:rgba(128,128,128,.28);}',
    '#fp-window-controls button[data-action="close"]:hover{background:#c42b1c;color:#fff;}',
    '#fp-window-controls button[data-action="close"]:active{background:#b22a1b;color:#fff;}',
    '#fp-window-controls svg{width:10px;height:10px;display:block;}',
    '#fp-window-controls .fp-restore-icon{display:none;}',
    '.top-bar{padding-right:158px !important;}'
  ].join('');
  function icon(inner) { return '<svg viewBox="0 0 10 10" aria-hidden="true">' + inner + '</svg>'; }
  function install() {
    if (document.getElementById('fp-window-controls')) return;
    var style = document.createElement('style');
    style.id = 'fp-window-chrome-style';
    style.textContent = CSS;
    document.head.appendChild(style);
    var bar = document.querySelector('.top-bar');
    var controls = document.createElement('div');
    controls.id = 'fp-window-controls';
    controls.innerHTML =
      '<button type="button" data-action="minimize" aria-label="Minimize">' + icon('<path d="M1 5h8" stroke="currentColor" stroke-width="1"/>') + '</button>' +
      '<button type="button" data-action="maximize" aria-label="Maximize"><span class="fp-max-icon">' + icon('<rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1"/>') + '</span><span class="fp-restore-icon">' + icon('<path d="M3 1.5h5.5V7" fill="none" stroke="currentColor" stroke-width="1"/><rect x="1.5" y="3" width="5.5" height="5.5" fill="none" stroke="currentColor" stroke-width="1"/>') + '</span></button>' +
      '<button type="button" data-action="close" aria-label="Close">' + icon('<path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1.1"/>') + '</button>';
    if (bar) {
      bar.appendChild(controls);
    } else {
      // Onboarding has no top bar; its step strip is the drag handle instead.
      document.body.appendChild(controls);
      controls.style.color = '#555';
    }
    controls.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    controls.addEventListener('click', function (e) {
      var button = e.target.closest('button');
      if (!button) return;
      e.preventDefault();
      e.stopPropagation();
      post('__windowControl', [button.getAttribute('data-action')]);
    });
    // Caption dragging: the shim's -webkit-app-region mapping is WebKit-only,
    // and WebView2's non-client support is deliberately off (see
    // onControllerReady). These listeners hand mousedown/right-click on the
    // page's title regions to the host, which starts the native move loop or
    // shows the system menu. The host reads the cursor itself, so no DPR math.
    var DRAG_SEL = '.top-bar, .sidebar, .sidebar-header, .sidebar-logo, .onboarding-steps';
    var NO_DRAG_SEL = '.top-bar-right, .sidebar-nav, .sidebar-footer, .nav-item,' +
      ' button, input, textarea, select, a, [contenteditable], #fp-window-controls';
    function inDragRegion(target) {
      return !!(target && target.closest && target.closest(DRAG_SEL) &&
                !target.closest(NO_DRAG_SEL));
    }
    window.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !inDragRegion(e.target)) return;
      e.preventDefault();
      post('__dragStart', []);
    }, true);
    window.addEventListener('contextmenu', function (e) {
      if (!inDragRegion(e.target)) return;
      e.preventDefault();
      post('__systemMenu', []);
    }, true);
    window.__fpWindowState = function (maximized) {
      var button = controls.querySelector('[data-action="maximize"]');
      if (!button) return;
      var maxIcon = button.querySelector('.fp-max-icon');
      var restoreIcon = button.querySelector('.fp-restore-icon');
      if (maxIcon) maxIcon.style.display = maximized ? 'none' : 'flex';
      if (restoreIcon) restoreIcon.style.display = maximized ? 'flex' : 'none';
      button.setAttribute('aria-label', maximized ? 'Restore' : 'Maximize');
    };
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install);
  } else {
    install();
  }
})();
)FPCSS";
  std::string script = App::instance().preludeScript() + "\n" +
                       kBridgeShimSource + "\n" + kConsoleHook;
  if (state_->kind == WindowKind::Main) {
    script += "\n";
    script += kWindowChromeScript;
  }
  state->webview->AddScriptToExecuteOnDocumentCreated(
      widen(script).c_str(),
      Callback<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>(
          [](HRESULT result, LPCWSTR) -> HRESULT {
            if (FAILED(result)) {
              std::fprintf(stderr,
                           "[webview2] shim injection failed: 0x%08lx\n",
                           static_cast<unsigned long>(result));
            }
            return S_OK;
          })
          .Get());

  state->webview->add_WebMessageReceived(
      Callback<ICoreWebView2WebMessageReceivedEventHandler>(
          [state](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args)
              -> HRESULT {
            // The shim's chrome transport posts a JS OBJECT, so the message is
            // available as JSON. TryGetWebMessageAsString would only work for a
            // string payload and silently return E_INVALIDARG otherwise.
            LPWSTR message = nullptr;
            if (args == nullptr || FAILED(args->get_WebMessageAsJson(&message)) ||
                message == nullptr) {
              return S_OK;
            }
            const std::string json = narrow(message);
            CoTaskMemFree(message);
            if (App::instance().options().verbose) {
              std::fprintf(stderr, "[bridge] inbound %s\n", json.c_str());
            }
            HandleBridgeMessage(state, json);
            return S_OK;
          })
          .Get(),
      nullptr);


  state->webview->add_NavigationStarting(
      Callback<ICoreWebView2NavigationStartingEventHandler>(
          [state](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args)
              -> HRESULT {
            LPWSTR uri = nullptr;
            if (args == nullptr || FAILED(args->get_Uri(&uri)) || uri == nullptr) {
              return S_OK;
            }
            const std::string target = narrow(uri);
            CoTaskMemFree(uri);
            if (App::instance().isAllowedNavigation(
                    static_cast<int>(state->kind), target)) {
              return S_OK;
            }
            args->put_Cancel(TRUE);
            // External links go to the default browser, never inside the app
            // origin (the WebKit hosts use the same navigation lockdown).
            if (target.rfind("http://", 0) == 0 || target.rfind("https://", 0) == 0) {
              const std::wstring wideTarget = widen(target);
              ShellExecuteW(state->hwnd, L"open", wideTarget.c_str(), nullptr,
                            nullptr, SW_SHOWNORMAL);
            }
            return S_OK;
          })
          .Get(),
      nullptr);

  state->webview->add_NewWindowRequested(
      Callback<ICoreWebView2NewWindowRequestedEventHandler>(
          [state](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args)
              -> HRESULT {
            LPWSTR uri = nullptr;
            if (args == nullptr || FAILED(args->get_Uri(&uri)) || uri == nullptr) {
              return S_OK;
            }
            const std::string target = narrow(uri);
            CoTaskMemFree(uri);
            args->put_Handled(TRUE);
            if (target.rfind("http://", 0) == 0 || target.rfind("https://", 0) == 0) {
              const std::wstring wideTarget = widen(target);
              ShellExecuteW(state->hwnd, L"open", wideTarget.c_str(), nullptr,
                            nullptr, SW_SHOWNORMAL);
            }
            return S_OK;
          })
          .Get(),
      nullptr);

  state->webview->add_NavigationCompleted(
      Callback<ICoreWebView2NavigationCompletedEventHandler>(
          [this, state](ICoreWebView2*,
                        ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
            if (!state->alive) return S_OK;
            BOOL success = TRUE;
            if (args != nullptr) args->get_IsSuccess(&success);
            if (!success) {
              COREWEBVIEW2_WEB_ERROR_STATUS status =
                  COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
              if (args != nullptr) args->get_WebErrorStatus(&status);
              std::fprintf(stderr, "[webview2] navigation failed: %d\n",
                           static_cast<int>(status));
            }
            if (navigationCompleted) {
              auto callback = navigationCompleted;
              navigationCompleted = nullptr;
              callback();
            }
            if (App::instance().options().verbose) {
              state->executeScript(
                  "console.error('[host] viewport '+window.innerWidth+'x'+"
                  "window.innerHeight+' dpr '+window.devicePixelRatio)");
            }
            pushMaximizeState(true);
            return S_OK;
          })
          .Get(),
      nullptr);

  if (initialUrl) {
    navigate(initialUrl());
  }
}

void WebViewWindow::navigate(const std::string& url) {
  if (!state_->alive || !state_->webview) return;
  const HRESULT hr = state_->webview->Navigate(widen(url).c_str());
  if (FAILED(hr)) {
    std::fprintf(stderr, "[webview2] Navigate(%s): 0x%08lx\n", url.c_str(),
                 static_cast<unsigned long>(hr));
  }
}

void WebViewWindow::resizeWebView() {
  if (!state_->controller || state_->hwnd == nullptr) return;
  RECT bounds{};
  if (!GetClientRect(state_->hwnd, &bounds)) return;
  state_->controller->put_Bounds(bounds);
}

void WebViewWindow::pushMaximizeState(bool force) {
  if (!state_ || !state_->alive || state_->hwnd == nullptr) return;
  const bool maximized = IsZoomed(state_->hwnd) != 0;
  if (!force && maximizeStateKnown_ && maximized == lastMaximized_) return;
  lastMaximized_ = maximized;
  maximizeStateKnown_ = true;
  state_->executeScript(std::string("window.__fpWindowState && window.__fpWindowState(") +
                        (maximized ? "true" : "false") + ");");
}

void WebViewWindow::showWindow(int command) {
  if (state_->hwnd == nullptr) return;
  ShowWindow(state_->hwnd, command);
  SetForegroundWindow(state_->hwnd);
}

void WebViewWindow::hideWindow() {
  if (state_->hwnd != nullptr) ShowWindow(state_->hwnd, SW_HIDE);
}

void WebViewWindow::focusWindow() {
  if (state_->hwnd == nullptr) return;
  ShowWindow(state_->hwnd, SW_SHOWNORMAL);
  SetForegroundWindow(state_->hwnd);
  if (state_->controller) state_->controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
}

void WebViewWindow::setDarkFrame(bool dark) {
  dark_ = dark;
  if (state_->hwnd == nullptr) return;
  applyDarkFrame(state_->hwnd, dark);
  // Repaint the client background so a resize does not flash white before the
  // WebView2 paints.
  InvalidateRect(state_->hwnd, nullptr, TRUE);
}

void WebViewWindow::destroy() {
  if (!state_) return;
  state_->alive = false;
  if (state_->controller) {
    state_->controller->Close();
    state_->controller.Reset();
  }
  state_->webview.Reset();
  if (state_->hwnd != nullptr) {
    SetWindowLongPtrW(state_->hwnd, GWLP_USERDATA, 0);
    DestroyWindow(state_->hwnd);
    state_->hwnd = nullptr;
  }
}

LRESULT CALLBACK WebViewWindow::WndProc(HWND hwnd, UINT message, WPARAM wparam,
                                        LPARAM lparam) {
  if (message == WM_NCCREATE) {
    auto* create = reinterpret_cast<CREATESTRUCTW*>(lparam);
    auto* self = static_cast<WebViewWindow*>(create->lpCreateParams);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
    return DefWindowProcW(hwnd, message, wparam, lparam);
  }
  auto* self = reinterpret_cast<WebViewWindow*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (self == nullptr) return DefWindowProcW(hwnd, message, wparam, lparam);
  return self->handleMessage(hwnd, message, wparam, lparam);
}

LRESULT WebViewWindow::handleMessage(HWND hwnd, UINT message, WPARAM wparam,
                                     LPARAM lparam) {
  if (messageHook) {
    bool handled = false;
    const LRESULT result = messageHook(message, wparam, lparam, &handled);
    if (handled) return result;
  }
  switch (message) {
    case WM_APP + 1:  // drain callbacks posted from core workers
      RunUiQueue();
      return 0;
    case WM_ERASEBKGND: {
      RECT rect{};
      GetClientRect(hwnd, &rect);
      const HBRUSH brush =
          CreateSolidBrush(dark_ ? RGB(0x29, 0x2b, 0x2f) : RGB(0xfa, 0xfa, 0xfa));
      FillRect(reinterpret_cast<HDC>(wparam), &rect, brush);
      DeleteObject(brush);
      return 1;
    }
    case WM_SIZE:
      resizeWebView();
      pushMaximizeState();
      return 0;
    case WM_NCCALCSIZE:
      // The frameless main window keeps its WS_THICKFRAME resize border when
      // floating, but a maximized window must not show that 6px border around
      // the work area: use the monitor work area as the client rect while
      // zoomed (the restore path falls back to the normal calculation). The
      // WS_MAXIMIZE style bit is checked as well because IsZoomed() may still
      // be false while the style transition is being processed.
      if (wparam != 0 && state_->kind == WindowKind::Main &&
          (IsZoomed(hwnd) ||
           (GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_MAXIMIZE) != 0)) {
        auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lparam);
        MONITORINFO monitor{};
        monitor.cbSize = sizeof(monitor);
        if (params != nullptr &&
            GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
                            &monitor)) {
          params->rgrc[0] = monitor.rcWork;
          return 0;
        }
      }
      break;
    case WM_DPICHANGED: {
      const RECT* suggested = reinterpret_cast<const RECT*>(lparam);
      if (suggested != nullptr) {
        SetWindowPos(hwnd, nullptr, suggested->left, suggested->top,
                     suggested->right - suggested->left,
                     suggested->bottom - suggested->top,
                     SWP_NOZORDER | SWP_NOACTIVATE);
      }
      resizeWebView();
      return 0;
    }
    case WM_GETMINMAXINFO: {
      auto* info = reinterpret_cast<MINMAXINFO*>(lparam);
      if (info != nullptr) {
        const UINT dpi = GetDpiForWindow(hwnd);
        const double scale = dpi == 0 ? 1.0 : static_cast<double>(dpi) / 96.0;
        info->ptMinTrackSize.x = static_cast<LONG>(minWidth_ * scale);
        info->ptMinTrackSize.y = static_cast<LONG>(minHeight_ * scale);
        // The main window is a WS_POPUP shell; without this a maximize would
        // cover the taskbar instead of the monitor work area.
        if (state_->kind == WindowKind::Main) {
          MONITORINFO monitor{};
          monitor.cbSize = sizeof(monitor);
          if (GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
                              &monitor)) {
            info->ptMaxPosition.x = monitor.rcWork.left - monitor.rcMonitor.left;
            info->ptMaxPosition.y = monitor.rcWork.top - monitor.rcMonitor.top;
            info->ptMaxSize.x = monitor.rcWork.right - monitor.rcWork.left;
            info->ptMaxSize.y = monitor.rcWork.bottom - monitor.rcWork.top;
          }
        }
      }
      return 0;
    }
    case WM_CLOSE:
      if (closeRequested && !closeRequested()) return 0;
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      state_->alive = false;
      state_->hwnd = nullptr;
      if (state_->kind == WindowKind::Main) PostQuitMessage(0);
      return 0;
    default:
      break;
  }
  return DefWindowProcW(hwnd, message, wparam, lparam);
}

}  // namespace win
}  // namespace fp
