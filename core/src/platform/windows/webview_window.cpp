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

  state_->hwnd = CreateWindowExW(
      0, className, title_.c_str(), WS_OVERLAPPEDWINDOW, CW_USEDEFAULT,
      CW_USEDEFAULT, width_, height_, nullptr, nullptr, instance, this);
  if (state_->hwnd == nullptr) {
    std::fprintf(stderr, "[window] CreateWindowExW failed: %s\n",
                 errorText("CreateWindowExW").c_str());
    return false;
  }
  int physicalWidth = width_;
  int physicalHeight = height_;
  physicalWindowSize(width_, height_, &physicalWidth, &physicalHeight);
  centerOnPrimaryMonitor(state_->hwnd, physicalWidth, physicalHeight);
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

  // Start WebView2 once the HWND exists; navigation waits for the controller.
  const auto state = state_;
  const std::string userData = App::instance().webViewUserDataDir();
  EnsureWebViewEnvironment(userData, [this, state](ICoreWebView2Environment* env) {
    if (!state->alive) return;
    if (env == nullptr) {
      showWebViewError(state->hwnd, "WebView2 is not available on this system.");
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
  const std::string script = App::instance().preludeScript() + "\n" +
                             kBridgeShimSource + "\n" + kConsoleHook;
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
      return 0;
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
