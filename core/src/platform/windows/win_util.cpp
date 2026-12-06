// rand_s is declared by the CRT only when this is defined before <cstdlib>.
#ifndef _CRT_RAND_S
#define _CRT_RAND_S
#endif
#include "win_util.hpp"

#include <bcrypt.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <sstream>

namespace fp {
namespace win {
namespace {

std::mutex g_uiMutex;
std::vector<std::function<void()>> g_uiQueue;
HWND g_uiWindow = nullptr;

}  // namespace

std::wstring widen(const std::string& utf8) {
  if (utf8.empty()) return std::wstring();
  const int size = MultiByteToWideChar(CP_UTF8, 0, utf8.data(),
                                       static_cast<int>(utf8.size()), nullptr, 0);
  if (size <= 0) return std::wstring();
  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()),
                      out.data(), size);
  return out;
}

std::string narrow(const std::wstring& utf16) {
  if (utf16.empty()) return std::string();
  const int size = WideCharToMultiByte(CP_UTF8, 0, utf16.data(),
                                       static_cast<int>(utf16.size()), nullptr, 0,
                                       nullptr, nullptr);
  if (size <= 0) return std::string();
  std::string out(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, utf16.data(), static_cast<int>(utf16.size()),
                      out.data(), size, nullptr, nullptr);
  return out;
}

std::string errorText(const std::string& what, DWORD code) {
  wchar_t* buffer = nullptr;
  const DWORD length = FormatMessageW(
      FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
          FORMAT_MESSAGE_IGNORE_INSERTS,
      nullptr, code, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
      reinterpret_cast<wchar_t*>(&buffer), 0, nullptr);
  std::wstring message;
  if (length != 0 && buffer != nullptr) message.assign(buffer, length);
  if (buffer != nullptr) LocalFree(buffer);
  while (!message.empty() &&
         (message.back() == L'\r' || message.back() == L'\n' || message.back() == L' ')) {
    message.pop_back();
  }
  std::string text = what + ": win32 error " + std::to_string(code);
  if (!message.empty()) text += ": " + narrow(message);
  return text;
}

std::string executableDirectory() {
  std::vector<wchar_t> buffer(MAX_PATH);
  for (;;) {
    const DWORD written =
        GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (written == 0) return std::string();
    if (written < buffer.size() - 1) {
      std::filesystem::path path(std::wstring(buffer.data(), written));
      return narrow(path.parent_path().wstring());
    }
    buffer.resize(buffer.size() * 2);
  }
}

std::string environment(const char* name, const std::string& fallback) {
  const std::wstring wideName = widen(name);
  const DWORD needed = GetEnvironmentVariableW(wideName.c_str(), nullptr, 0);
  if (needed == 0) return fallback;
  std::wstring value(needed, L'\0');
  const DWORD written =
      GetEnvironmentVariableW(wideName.c_str(), value.data(), needed);
  if (written == 0 || written >= needed) return fallback;
  value.resize(written);
  const std::string text = narrow(value);
  return text.empty() ? fallback : text;
}

std::string localAppDataPath(const std::string& relative) {
  const std::string base = environment("LOCALAPPDATA");
  if (base.empty()) return std::string();
  return relative.empty() ? base : base + "\\" + relative;
}

bool ensureDirectory(const std::string& path, std::string* error) {
  if (path.empty()) {
    if (error != nullptr) *error = "empty directory path";
    return false;
  }
  std::error_code ec;
  std::filesystem::create_directories(std::filesystem::path(widen(path)), ec);
  if (ec) {
    if (error != nullptr) *error = "create_directories " + path + ": " + ec.message();
    return false;
  }
  return true;
}

bool fileExists(const std::string& path) {
  const DWORD attributes = GetFileAttributesW(widen(path).c_str());
  return attributes != INVALID_FILE_ATTRIBUTES &&
         (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool directoryExists(const std::string& path) {
  const DWORD attributes = GetFileAttributesW(widen(path).c_str());
  return attributes != INVALID_FILE_ATTRIBUTES &&
         (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

bool readTextFile(const std::string& path, std::string* out) {
  std::ifstream in(std::filesystem::path(widen(path)), std::ios::binary);
  if (!in) return false;
  std::string data((std::istreambuf_iterator<char>(in)),
                   std::istreambuf_iterator<char>());
  if (data.size() > 8u * 1024u * 1024u) return false;
  *out = std::move(data);
  return true;
}

std::string formatUtcNow() {
  SYSTEMTIME utc{};
  GetSystemTime(&utc);
  char buffer[32];
  std::snprintf(buffer, sizeof(buffer), "%04u-%02u-%02uT%02u:%02u:%02uZ",
                utc.wYear, utc.wMonth, utc.wDay, utc.wHour, utc.wMinute,
                utc.wSecond);
  return std::string(buffer);
}

void PostToUi(std::function<void()> fn) {
  if (!fn) return;
  {
    std::lock_guard<std::mutex> lock(g_uiMutex);
    g_uiQueue.push_back(std::move(fn));
  }
  if (g_uiWindow != nullptr) {
    PostMessageW(g_uiWindow, WM_APP + 1, 0, 0);
  }
}

void RunUiQueue() {
  std::vector<std::function<void()>> queued;
  {
    std::lock_guard<std::mutex> lock(g_uiMutex);
    queued.swap(g_uiQueue);
  }
  for (auto& fn : queued) {
    try {
      fn();
    } catch (...) {
      // A UI callback must never take the process down; the failure is already
      // reported through the bridge/log path.
    }
  }
}

void ClearUiQueue() {
  std::lock_guard<std::mutex> lock(g_uiMutex);
  g_uiQueue.clear();
}

void SetUiWindow(HWND window) { g_uiWindow = window; }

int64_t nowMillis() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

std::string randomHex(size_t bytes) {
  std::vector<unsigned char> buffer(bytes, 0);
  if (BCryptGenRandom(nullptr, buffer.data(), static_cast<ULONG>(buffer.size()),
                      BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
    // rand_s is the CRT fallback; the token only isolates the dev loopback
    // origin, it is not a security boundary for a local desktop app.
    for (auto& byte : buffer) {
      unsigned int value = 0;
      rand_s(&value);
      byte = static_cast<unsigned char>(value & 0xFF);
    }
  }
  static const char* kHex = "0123456789abcdef";
  std::string out;
  out.reserve(bytes * 2);
  for (unsigned char byte : buffer) {
    out.push_back(kHex[byte >> 4]);
    out.push_back(kHex[byte & 0x0F]);
  }
  return out;
}

}  // namespace win
}  // namespace fp
