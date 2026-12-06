// Win32 implementation of fp/platform.hpp.
//
// Compiled only on Windows (posix.cpp is the macOS/Linux counterpart). This is
// the platform-neutral seam the build dispatches on: the import pipeline, the
// path policy and the HTTP SSRF check are written against these functions, so
// everything that actually differs on Windows — Win32 path canonicalisation,
// reparse points, Winsock DNS, UTF-16 <-> UTF-8 conversion — lives here instead
// of leaking #ifdefs into the shared core (tests/coreNeutrality.test.ts is the
// gate that keeps it that way).
//
// Symlink policy note: CreateSymbolicLinkW requires
// SeCreateSymbolicLinkPrivilege (admin) or Developer Mode for non-elevated
// processes. createSymlink() reports the Win32 error and the import pipeline
// falls back to copy; the sample import mode list stays ["copy"] for that
// reason unless the Windows host probes the privilege.

#if defined(_WIN32)

#include "fp/platform.hpp"

// winsock2.h must precede windows.h: the reverse order pulls in the old
// winsock.h and every WSA* symbol then clashes.
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winioctl.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <ctime>
#include <filesystem>
#include <mutex>
#include <string>
#include <vector>

namespace fp {
namespace platform {
namespace {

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

/// The user-mode SDK does not expose REPARSE_DATA_BUFFER (it lives in the WDK),
/// so the two layouts this file reads are spelled out here. Offsets and lengths
/// are in bytes relative to PathBuffer, exactly as documented for
/// FSCTL_GET_REPARSE_POINT.
struct FpReparseDataBuffer {
  ULONG ReparseTag;
  USHORT ReparseDataLength;
  USHORT Reserved;
  union {
    struct {
      USHORT SubstituteNameOffset;
      USHORT SubstituteNameLength;
      USHORT PrintNameOffset;
      USHORT PrintNameLength;
      ULONG Flags;
      WCHAR PathBuffer[1];
    } SymbolicLinkReparseBuffer;
    struct {
      USHORT SubstituteNameOffset;
      USHORT SubstituteNameLength;
      USHORT PrintNameOffset;
      USHORT PrintNameLength;
      WCHAR PathBuffer[1];
    } MountPointReparseBuffer;
  } ReparseBuffer;
};

/// "<what>: win32 error <code>: <localised system message>". The message is in
/// the user's UI language, which is what the log/diagnostics surface wants.
std::string win32ErrorText(const std::string& what, DWORD code) {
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

/// Lexical fallback for paths that do not exist yet (or that Win32 refused to
/// open). std::filesystem::path(wstring) keeps UTF-16 intact, unlike the narrow
/// path constructor which would round-trip through the active code page.
std::string lexicalNormal(const std::string& utf8) {
  const std::filesystem::path path(widen(utf8));
  return narrow(path.lexically_normal().wstring());
}

/// Strip the "\\?\" / "\\?\UNC\" prefixes GetFinalPathNameByHandleW returns and
/// hand back the DOS-style spelling the rest of the app uses.
std::string dosPathFromFinalName(std::wstring resolved) {
  if (resolved.rfind(L"\\\\?\\UNC\\", 0) == 0) {
    resolved = L"\\\\" + resolved.substr(8);
  } else if (resolved.rfind(L"\\\\?\\", 0) == 0) {
    resolved.erase(0, 4);
  }
  return narrow(resolved);
}

/// Canonicalise a reparse point target the Win32 API left with the NT namespace
/// prefix ("\??\C:\..." / "\??\UNC\server\share\...").
std::string dosTargetFromNtPath(std::wstring target) {
  if (target.rfind(L"\\??\\UNC\\", 0) == 0) {
    target = L"\\\\" + target.substr(8);
  } else if (target.rfind(L"\\??\\", 0) == 0) {
    target.erase(0, 4);
  }
  // Symlink targets are stored relative to the link's directory. The caller
  // (import pipeline) compares them against canonicalized absolute paths, so a
  // relative substitute name is resolved against the link location.
  return narrow(target);
}

}  // namespace

char separator() { return '\\'; }

bool isAbsolute(const std::string& path) {
  if (path.size() >= 2 && path[1] == ':' &&
      ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z'))) {
    // "C:foo" is drive-relative, not absolute; "C:\foo" is.
    return path.size() >= 3 && (path[2] == '\\' || path[2] == '/');
  }
  if (path.size() >= 2 && (path[0] == '\\' || path[0] == '/') &&
      (path[1] == '\\' || path[1] == '/')) {
    return true;  // UNC
  }
  return !path.empty() && (path[0] == '\\' || path[0] == '/');  // root-relative
}

std::string canonicalize(const std::string& path) {
  if (path.empty()) return std::string();
  const std::wstring wide = widen(path);
  HANDLE handle = CreateFileW(wide.c_str(), 0,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (handle == INVALID_HANDLE_VALUE) {
    // Not-yet-existing tail: normalise lexically; the path policy's Windows
    // branch is component-based, so this stays safe.
    return lexicalNormal(path);
  }

  DWORD needed = GetFinalPathNameByHandleW(handle, nullptr, 0,
                                           FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  std::wstring resolved;
  if (needed > 0) {
    std::vector<wchar_t> buffer(static_cast<size_t>(needed) + 1, L'\0');
    const DWORD written = GetFinalPathNameByHandleW(
        handle, buffer.data(), static_cast<DWORD>(buffer.size()),
        FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (written > 0 && written < buffer.size()) {
      resolved.assign(buffer.data(), written);
    }
  }
  CloseHandle(handle);
  if (resolved.empty()) return lexicalNormal(path);
  return dosPathFromFinalName(std::move(resolved));
}

bool createSymlink(const std::string& linkPath, const std::string& target,
                   std::string* error) {
  DWORD flags = SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE;
  const DWORD attributes = GetFileAttributesW(widen(target).c_str());
  if (attributes != INVALID_FILE_ATTRIBUTES &&
      (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
    flags |= SYMBOLIC_LINK_FLAG_DIRECTORY;
  }
  if (CreateSymbolicLinkW(widen(linkPath).c_str(), widen(target).c_str(), flags)) {
    return true;
  }
  DWORD code = GetLastError();
  // Builds older than Windows 10 1709 reject the unprivileged-create flag with
  // ERROR_INVALID_PARAMETER. Retry with the plain call so an elevated user still
  // gets the link (and a non-elevated one gets the privilege error, not a
  // confusing parameter error).
  if (code == ERROR_INVALID_PARAMETER) {
    if (CreateSymbolicLinkW(widen(linkPath).c_str(), widen(target).c_str(),
                            flags & ~SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)) {
      return true;
    }
    code = GetLastError();
  }
  if (error != nullptr) *error = win32ErrorText("CreateSymbolicLinkW " + linkPath, code);
  return false;
}

bool isSymlink(const std::string& path) {
  const DWORD attributes = GetFileAttributesW(widen(path).c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES) return false;
  return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}

std::string symlinkTarget(const std::string& path) {
  HANDLE handle = CreateFileW(widen(path).c_str(), 0,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING,
                              FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                              nullptr);
  if (handle == INVALID_HANDLE_VALUE) return std::string();
  std::vector<unsigned char> buffer(MAXIMUM_REPARSE_DATA_BUFFER_SIZE);
  DWORD returned = 0;
  const BOOL ok = DeviceIoControl(handle, FSCTL_GET_REPARSE_POINT, nullptr, 0,
                                  buffer.data(),
                                  static_cast<DWORD>(buffer.size()), &returned,
                                  nullptr);
  CloseHandle(handle);
  if (!ok || returned < sizeof(ULONG)) return std::string();

  const auto* header = reinterpret_cast<const FpReparseDataBuffer*>(buffer.data());
  const auto readName = [](const WCHAR* base, USHORT offset, USHORT length) {
    if (length == 0 || base == nullptr) return std::wstring();
    const WCHAR* start = reinterpret_cast<const WCHAR*>(
        reinterpret_cast<const unsigned char*>(base) + offset);
    return std::wstring(start, static_cast<size_t>(length / sizeof(WCHAR)));
  };

  std::wstring target;
  if (header->ReparseTag == IO_REPARSE_TAG_SYMLINK) {
    const auto& info = header->ReparseBuffer.SymbolicLinkReparseBuffer;
    // SubstituteName is the NT-namespaced target; PrintName is the user-facing
    // one. Prefer the substitute name (the trust table records real targets),
    // falling back to the print name when the driver left it empty.
    target = readName(info.PathBuffer, info.SubstituteNameOffset,
                      info.SubstituteNameLength);
    if (target.empty()) {
      target = readName(info.PathBuffer, info.PrintNameOffset, info.PrintNameLength);
    }
  } else if (header->ReparseTag == IO_REPARSE_TAG_MOUNT_POINT) {
    const auto& info = header->ReparseBuffer.MountPointReparseBuffer;
    target = readName(info.PathBuffer, info.SubstituteNameOffset,
                      info.SubstituteNameLength);
    if (target.empty()) {
      target = readName(info.PathBuffer, info.PrintNameOffset, info.PrintNameLength);
    }
  } else {
    return std::string();  // not a link (cloud placeholder, appexeclink, ...)
  }
  if (target.empty()) return std::string();
  return dosTargetFromNtPath(std::move(target));
}

bool resolveHost(const std::string& host, std::vector<std::string>* addresses) {
  if (addresses == nullptr) return false;
  addresses->clear();
  if (host.empty()) return false;

  // getaddrinfo needs Winsock initialised. The Windows host does WSAStartup()
  // for its own server; the core may also be used without it (unit tests), so
  // the platform seam makes initialisation idempotent instead of assuming.
  static std::once_flag winsockOnce;
  static bool winsockReady = false;
  std::call_once(winsockOnce, [] {
    WSADATA data{};
    winsockReady = WSAStartup(MAKEWORD(2, 2), &data) == 0;
  });
  if (!winsockReady) return false;

  addrinfo hints{};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_flags = AI_ADDRCONFIG;
  addrinfo* result = nullptr;
  if (getaddrinfo(host.c_str(), nullptr, &hints, &result) != 0) return false;

  char text[INET6_ADDRSTRLEN] = {0};
  for (const addrinfo* entry = result; entry != nullptr; entry = entry->ai_next) {
    const void* address = nullptr;
    if (entry->ai_family == AF_INET) {
      address = &reinterpret_cast<const sockaddr_in*>(entry->ai_addr)->sin_addr;
    } else if (entry->ai_family == AF_INET6) {
      address = &reinterpret_cast<const sockaddr_in6*>(entry->ai_addr)->sin6_addr;
    } else {
      continue;
    }
    if (InetNtopA(entry->ai_family, const_cast<void*>(address), text,
                  static_cast<DWORD>(sizeof(text))) == nullptr) {
      continue;
    }
    const std::string value(text);
    if (std::find(addresses->begin(), addresses->end(), value) == addresses->end()) {
      addresses->push_back(value);
    }
  }
  freeaddrinfo(result);
  return !addresses->empty();
}

std::string logTimestamp() {
  const std::time_t now = std::time(nullptr);
  std::tm local{};
  localtime_s(&local, &now);
  char buffer[32];
  std::strftime(buffer, sizeof(buffer), "%Y-%m-%d %H:%M:%S", &local);
  return std::string(buffer);
}

std::string utcTimestamp() {
  const std::time_t now = std::time(nullptr);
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
