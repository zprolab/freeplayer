// POSIX implementation of fp/platform.hpp (macOS, Linux).
//
// Compiled only on non-Windows targets; src/platform/win32.cpp provides the
// Win32 counterpart with the same semantics.

#if !defined(_WIN32)

#include "fp/platform.hpp"

#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <chrono>
#include <ctime>
#include <filesystem>

namespace fp {
namespace platform {
namespace {

std::string errorText(const std::string& what, int code) {
  return what + ": " + std::string(strerror(code));
}

}  // namespace

char separator() { return '/'; }

bool isAbsolute(const std::string& path) {
  return !path.empty() && path.front() == '/';
}

std::string canonicalize(const std::string& path) {
  if (path.empty()) return path;
  // realpath needs every component to exist. The import pipeline uses this for
  // containment checks on not-yet-created targets, so fall back to the longest
  // existing prefix and re-append the resolved tail.
  char buffer[PATH_MAX];
  if (realpath(path.c_str(), buffer) != nullptr) return std::string(buffer);

  std::string prefix = path;
  std::string tail;
  while (!prefix.empty()) {
    const size_t slash = prefix.find_last_of('/');
    if (slash == std::string::npos) break;
    tail = prefix.substr(slash) + tail;
    prefix = prefix.substr(0, slash);
    if (prefix.empty()) prefix = "/";
    if (realpath(prefix.c_str(), buffer) != nullptr) {
      // The tail does not exist, so re-append it lexically normalised: a
      // "a/../b" tail must not survive into a containment check.
      std::string resolved = buffer;
      resolved += tail;
      return std::filesystem::path(resolved).lexically_normal().string();
    }
    if (prefix == "/") break;
  }
  return std::filesystem::path(path).lexically_normal().string();
}

bool createSymlink(const std::string& linkPath, const std::string& target,
                   std::string* error) {
  if (::symlink(target.c_str(), linkPath.c_str()) != 0) {
    if (error != nullptr) *error = errorText("symlink " + linkPath, errno);
    return false;
  }
  return true;
}

bool isSymlink(const std::string& path) {
  struct stat st {};
  if (::lstat(path.c_str(), &st) != 0) return false;
  return S_ISLNK(st.st_mode);
}

std::string symlinkTarget(const std::string& path) {
  char buffer[PATH_MAX];
  const ssize_t n = ::readlink(path.c_str(), buffer, sizeof(buffer) - 1);
  if (n <= 0) return std::string();
  buffer[n] = '\0';
  return std::string(buffer);
}

bool resolveHost(const std::string& host, std::vector<std::string>* addresses) {
  if (addresses == nullptr || host.empty()) return false;
  addresses->clear();
  struct addrinfo hints {};
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  struct addrinfo* result = nullptr;
  if (::getaddrinfo(host.c_str(), nullptr, &hints, &result) != 0) return false;
  for (struct addrinfo* entry = result; entry != nullptr; entry = entry->ai_next) {
    char buffer[INET6_ADDRSTRLEN] = {0};
    const void* address = nullptr;
    if (entry->ai_family == AF_INET) {
      address = &reinterpret_cast<struct sockaddr_in*>(entry->ai_addr)->sin_addr;
    } else if (entry->ai_family == AF_INET6) {
      address = &reinterpret_cast<struct sockaddr_in6*>(entry->ai_addr)->sin6_addr;
    } else {
      continue;
    }
    if (::inet_ntop(entry->ai_family, address, buffer, sizeof(buffer)) != nullptr) {
      addresses->push_back(buffer);
    }
  }
  ::freeaddrinfo(result);
  return !addresses->empty();
}

std::string logTimestamp() {
  std::time_t now = std::time(nullptr);
  std::tm local{};
  localtime_r(&now, &local);
  char buffer[32];
  std::strftime(buffer, sizeof(buffer), "%Y-%m-%d %H:%M:%S", &local);
  return std::string(buffer);
}

std::string utcTimestamp() {
  std::time_t now = std::time(nullptr);
  std::tm utc{};
  gmtime_r(&now, &utc);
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

#endif  // !_WIN32
