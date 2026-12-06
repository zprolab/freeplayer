// FreePlayer Windows host — process entry point.
//
// A single-instance Win32 GUI process: STA COM apartment (WebView2 and the
// shell pickers require it), UTF-8 command line parsing, then App::run().
// Command-line/environment overrides mirror the macOS dev binary:
//
//   --web-root DIR        serve DIR instead of <exe>/web or ../dist
//   --db PATH             config database override (also FP_DB)
//   --plugins-dir DIR     plugin directory override
//   --url URL             dev only: load an external dev server instead of dist
//   --hidden              start without showing the main window (login item)
//   --verbose             verbose core logging (also FP_VERBOSE)
//   --dev                 enable WebView2 devtools/context menu
//   --self-test           run the headless host-service checks and exit
//   --smoke-seconds N     development smoke: auto-quit after N seconds
//   --smoke-screenshot P  development smoke: save a PNG then quit
#include <windows.h>
#include <shobjidl.h>
#include <shellapi.h>

#include <string>
#include <vector>

#include "app.hpp"
#include "self_test.hpp"
#include "win_util.hpp"
#include "webview_window.hpp"

namespace {

std::string argValue(int argc, wchar_t** argv, int* index) {
  if (*index + 1 >= argc) return std::string();
  ++(*index);
  return fp::win::narrow(argv[*index]);
}

bool parseCommandLine(int argc, wchar_t** argv, fp::win::StartupOptions* options) {
  for (int i = 1; i < argc; ++i) {
    const std::wstring flag = argv[i];
    if (flag == L"--web-root") {
      options->webRoot = argValue(argc, argv, &i);
    } else if (flag == L"--db") {
      options->configDb = argValue(argc, argv, &i);
    } else if (flag == L"--plugins-dir") {
      options->pluginsDir = argValue(argc, argv, &i);
    } else if (flag == L"--app-support") {
      options->appSupport = argValue(argc, argv, &i);
    } else if (flag == L"--url") {
      options->url = argValue(argc, argv, &i);
    } else if (flag == L"--hidden") {
      options->hidden = true;
    } else if (flag == L"--verbose") {
      options->verbose = true;
    } else if (flag == L"--dev") {
      options->dev = true;
    } else if (flag == L"--self-test") {
      options->selfTest = true;
    } else if (flag == L"--smoke-seconds") {
      const std::string value = argValue(argc, argv, &i);
      options->smokeSeconds = value.empty() ? 0 : std::atoi(value.c_str());
    } else if (flag == L"--smoke-screenshot") {
      options->smokeScreenshot = argValue(argc, argv, &i);
    } else if (flag == L"--help" || flag == L"-h") {
      return false;
    } else {
      std::fprintf(stderr, "[main] ignoring unknown argument\n");
    }
  }
  return true;
}

}  // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE /*previous*/, PWSTR /*commandLine*/,
                    int /*show*/) {
  // WebView2 and the IFileOpenDialog pickers both require an STA UI thread.
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return 1;

  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  fp::win::StartupOptions options;
  if (argv == nullptr || !parseCommandLine(argc, argv, &options)) {
    if (argv != nullptr) LocalFree(argv);
    MessageBoxW(nullptr,
                L"FreePlayer — local music player\n\n"
                L"  --web-root DIR\n  --db PATH\n  --app-support DIR\n"
                L"  --plugins-dir DIR\n  --url URL\n  --hidden\n  --verbose\n  --dev\n",
                L"FreePlayer", MB_OK | MB_ICONINFORMATION);
    CoUninitialize();
    return argv == nullptr ? 1 : 0;
  }
  LocalFree(argv);

  if (options.selfTest) {
    // Headless host-service gate: no window, no loopback server, no tray.
    const int code = fp::win::RunSelfTest();
    CoUninitialize();
    return code;
  }

  // One instance per user session: a second launch raises the existing window.
  // The AppUserModelID groups the window/taskbar entry under FreePlayer instead
  // of under the generic host executable.
  SetCurrentProcessExplicitAppUserModelID(L"com.zprolab.FreePlayer");
  HANDLE instanceMutex = CreateMutexW(nullptr, FALSE, L"Local\\FreePlayer.SingleInstance");
  if (instanceMutex != nullptr && GetLastError() == ERROR_ALREADY_EXISTS) {
    HWND existing = FindWindowW(fp::win::kMainWindowClass, nullptr);
    if (existing != nullptr) {
      PostMessageW(existing, WM_APP + 3, 0, 0);
    }
    CloseHandle(instanceMutex);
    CoUninitialize();
    return 0;
  }

  fp::win::App& app = fp::win::App::instance();
  int exitCode = 1;
  if (app.initialize(instance, std::move(options))) {
    exitCode = app.run();
  } else {
    app.shutdown();
  }
  if (instanceMutex != nullptr) CloseHandle(instanceMutex);
  CoUninitialize();
  return exitCode;
}
