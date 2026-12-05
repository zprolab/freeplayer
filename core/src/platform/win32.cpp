// Win32 implementation of fp/platform.hpp.
//
// Compiled only on Windows (the POSIX file is the macOS/Linux counterpart).
// This is the platform-neutral seam the plan calls for: the import pipeline and
// the path policy are already written against these functions, so porting to
// Windows is a single file plus the host's WebView2/Media Foundation adapters.
//
// Symlink policy note: CreateSymbolicLinkW requires
// SeCreateSymbolicLinkPrivilege (admin) or Developer Mode for non-elevated
// processes. createSymlink() therefore reports a clean error and the caller
// falls back to copy — that is also why the Windows capability set will
// advertise importModes ["copy"] until the host probes the privilege.

#if defined(_WIN32)

#include "fp/platform.hpp"

#include <windows.h>

#include <chrono>
#include <ctime>
#include <filesystem>
#include <string>
#include <vector>

namespace fp {
namespace platform {
namespace {

std::string errorText(const std::string& what) {
  return what + ": win32 error " + std::to_string(static_cast<long>(GetLastError()));
}

std::wstring widen(const std::string& utf8) {
  if (utf8.empty()) return std::wstring();
  const int size = MultiByteToWideChar(CP_UTF8, 0, utf8.data(),
                                       static_cast<int>(utf8.size()), nullptr, 0);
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
  std::string out(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, utf16.data(), static_cast<int>(utf16.size()),
                      out.data(), size, nullptr, nullptr);
  return out;
}

}  // namespace

char separator() { return '\\'; }

bool isAbsolute(const std::string& path) {
  if (path.size() >= 2 && path[1] == ':') return true;          // C:\...
  if (path.size() >= 2 && path[0] == '\\' && path[1] == '\\') return true;  // UNC
  return !path.empty() && (path[0] == '\\' || path[0] == '/');
}

std::string canonicalize(const std::string& path) {
  const std::wstring wide = widen(path);
  HANDLE handle = CreateFileW(wide.c_str(), 0,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (handle == INVALID_HANDLE_VALUE) {
    // Not-yet-existing tail: normalise lexically; the path policy's Windows
    // branch is component-based, so this stays safe.
    return std::filesystem::path(path).lexically_normal().string();
  }
  DWORD required = GetFinalPathNameByHandleW(handle, nullptr, 0, FILE_NAME_NORMALIZED);
  std::wstring resolved(required > 0 ? required : 0, L'\0');
  if (required > 0) {
    const DWORD written = GetFinalPathNameByHandleW(
        handle, resolved.data(), static_cast<DWORD>(resolved.size()),
        FILE_NAME_NORMALIZED);
    if (written > 0 && written < resolved.size()) {
      resolved.resize(written);
    } else {
      resolved.clear();
    }
  }
  CloseHandle(handle);
  if (resolved.empty()) return path;
  // Strip the \\?\ prefix the API returns for normalised paths.
  if (resolved.rfind(L"\\\\?\\", 0) == 0) resolved.erase(0, 4);
  return narrow(resolved);
}

bool createSymlink(const std::string& linkPath, const std::string& target,
                   std::string* error) {
  DWORD flags = 0;
  struct _stat64 st {};
  if (_stat64(target.c_str(), &st) == 0 && (st.st_mode & _S_IFDIR)) {
    flags = SYMBOLIC_LINK_FLAG_DIRECTORY;
  }
  flags |= SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE;
  if (!CreateSymbolicLinkW(widen(linkPath).c_str(), widen(target).c_str(), flags)) {
    if (error != nullptr) *error = errorText("CreateSymbolicLinkW " + linkPath);
    return false;
  }
  return true;
}

bool isSymlink(const std::string& path) {
  const DWORD attributes = GetFileAttributesW(widen(path).c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES) return false;
  return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}

std::string symlinkTarget(const std::string& path) {
  // A reparse point can be a symlink, a junction or a cloud placeholder; the
  // host-side Windows port will fill this in with
  // DeviceIoControl(FSCTL_GET_REPARSE_POINT). Until then the trust table simply
  // never matches, which fails closed (the file is rejected) — the safe default.
  (void)path;
  return std::string();
}

bool resolveHost(const std::string& host, std::vector<std::string>* addresses) {
  // The Windows host will implement this with Winsock getaddrinfo + InetNtopW.
  // Failing closed keeps the SSRF policy safe until then: no address evidence
  // means the request is refused.
  (void)host;
  if (addresses != nullptr) addresses->clear();
  return false;
}

std::string logTimestamp() {
  std::time_t now = std::time(nullptr);
  std::tm local{};
  localtime_s(&local, &now);
  char buffer[32];
  std::strftime(buffer, sizeof(buffer), "%Y-%m-%d %H:%M:%S", &local);
  return std::string(buffer);
}

std::string utcTimestamp() {
  std::time_t now = std::time(nullptr);
  std::tm utc{};
  gmtime_s(&utc, &now);
  char buffer[32];
  std::strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return std::string(buffer);
}

int64_t nowMillis() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

}  // namespace platform
}  // namespace fp

#endif  // _WIN32
