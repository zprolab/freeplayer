// FreePlayer Windows host — one Win32 window hosting one WebView2 control.
//
// The main window and the Equalizer window use the same class: both load the
// same loopback origin (the EQ one adds ?view=eq) and both inject the shared
// bridge shim, so a bridge call from either window goes through the same
// dispatcher. Window state is shared with the asynchronous WebView2 callbacks
// through `WebViewState` so a window destroyed while the environment is still
// initializing cannot resurrect a dangling `this`.
#pragma once

#include <windows.h>
#include <wrl/client.h>

#include <functional>
#include <memory>
#include <string>

struct ICoreWebView2;
struct ICoreWebView2Controller;
struct ICoreWebView2Environment;

namespace fp {
namespace win {

enum class WindowKind { Main, Equalizer };

/// The parts of a window the asynchronous WebView2 callbacks touch. All access
/// happens on the UI thread; `alive` closes the window-destroyed race.
struct WebViewState {
  HWND hwnd = nullptr;
  bool alive = true;
  WindowKind kind = WindowKind::Main;
  Microsoft::WRL::ComPtr<ICoreWebView2Controller> controller;
  Microsoft::WRL::ComPtr<ICoreWebView2> webview;

  void postJson(const std::string& json) const;
  void executeScript(const std::string& script) const;
};

class WebViewWindow {
 public:
  WebViewWindow(WindowKind kind, std::wstring title, int width, int height,
                int minWidth, int minHeight);
  ~WebViewWindow();
  WebViewWindow(const WebViewWindow&) = delete;
  WebViewWindow& operator=(const WebViewWindow&) = delete;

  /// Creates the HWND and kicks off WebView2 initialization. `hidden` keeps the
  /// window off-screen (start-at-login / --hidden).
  bool create(HINSTANCE instance, bool hidden);

  HWND hwnd() const { return state_->hwnd; }
  WindowKind kind() const { return state_->kind; }
  std::shared_ptr<WebViewState> state() const { return state_; }
  bool ready() const { return state_->webview != nullptr; }

  void navigate(const std::string& url);
  void showWindow(int command);
  void hideWindow();
  void focusWindow();
  void setDarkFrame(bool dark);
  void destroy();

  /// The initial URL this window should load once the controller is ready.
  std::function<std::string()> initialUrl;

  /// Fired once the first navigation completes (used by the smoke hook).
  std::function<void()> navigationCompleted;

  /// WM_CLOSE handler: return true to let the window be destroyed, false to
  /// keep it alive (close-to-tray hides it instead).
  std::function<bool()> closeRequested;

  /// WndProc-side hook for messages the App owns (tray callback, UI queue).
  std::function<LRESULT(UINT, WPARAM, LPARAM, bool*)> messageHook;

 private:
  LRESULT handleMessage(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam);
  static LRESULT CALLBACK WndProc(HWND hwnd, UINT message, WPARAM wparam,
                                  LPARAM lparam);
  void installWebView(ICoreWebView2Environment* environment);
  void onControllerReady(ICoreWebView2Controller* controller);
  void resizeWebView();
  /// Tell the injected window chrome whether the window is maximized so the
  /// custom maximize/restore button shows the right glyph. `force` is used after
  /// a navigation, when the document starts with the default (maximize) glyph.
  void pushMaximizeState(bool force = false);

  std::shared_ptr<WebViewState> state_;
  std::wstring title_;
  int width_ = 1280;
  int height_ = 820;
  int minWidth_ = 960;
  int minHeight_ = 600;
  bool hidden_ = false;
  bool dark_ = true;
  bool lastMaximized_ = false;
  bool maximizeStateKnown_ = false;
  HINSTANCE instance_ = nullptr;
};

/// One process-wide WebView2 environment (user data folder under %LOCALAPPDATA%).
/// Callbacks run on the UI thread after the environment is ready.
void EnsureWebViewEnvironment(
    const std::string& userDataDir,
    std::function<void(ICoreWebView2Environment*)> ready);

/// Class names shared with the single-instance lookup in main.cpp.
extern const wchar_t* const kMainWindowClass;
extern const wchar_t* const kEqWindowClass;

}  // namespace win
}  // namespace fp
