// FreePlayer Windows host — shared Win32/UTF-8 helpers.
//
// The whole host speaks UTF-8 std::string internally (the C ABI and the bridge
// JSON are UTF-8), so every Win32 call that takes/returns text goes through
// widen()/narrow() here. Keeping that conversion in one place is what makes
// Chinese/Japanese library paths work on a Windows install whose ANSI code page
// is not UTF-8 (the process manifest opts into UTF-8 anyway, but explicit
// MultiByteToWideChar is the part we control).
#pragma once

#include <cstdint>
#include <functional>
#include <string>
#include <vector>

#include <windows.h>

namespace fp {
namespace win {

std::wstring widen(const std::string& utf8);
std::string narrow(const std::wstring& utf16);

/// "<what>: win32 error <code>: <system message>".
std::string errorText(const std::string& what, DWORD code = GetLastError());

/// Current executable's directory (no trailing separator), UTF-8.
std::string executableDirectory();

/// UTF-8 value of an environment variable, or the fallback when unset/empty.
std::string environment(const char* name, const std::string& fallback = std::string());

/// %LOCALAPPDATA%\<app>\... convenience. Empty when LOCALAPPDATA is missing.
std::string localAppDataPath(const std::string& relative);

/// Recursively create a directory; false (with error) on failure.
bool ensureDirectory(const std::string& path, std::string* error);

bool fileExists(const std::string& path);
bool directoryExists(const std::string& path);

/// Read a whole UTF-8 file (used for the dev shim override and diagnostics).
bool readTextFile(const std::string& path, std::string* out);

std::string formatUtcNow();

/// Dispatch `fn` on the thread that owns the UI (the main window message loop).
/// Safe from any core worker thread; drains in RunUiQueue(). The queue is a
/// process-global singleton because the core event sink has no host pointer.
void PostToUi(std::function<void()> fn);
void RunUiQueue();
/// Drop queued callbacks without running them (process teardown: a callback
/// would touch a window that is already gone).
void ClearUiQueue();
/// Register the window that receives the "drain the UI queue" message.
void SetUiWindow(HWND window);

/// Lower-case hex token with `bytes` random bytes (loopback server token).
std::string randomHex(size_t bytes);

/// Monotonic milliseconds (diagnostics / smoke timeouts).
int64_t nowMillis();

}  // namespace win
}  // namespace fp
