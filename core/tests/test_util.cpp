#include "test_util.hpp"

#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>

#include "fp/json.hpp"

#ifdef _WIN32
#include <process.h>
#else
#include <unistd.h>
#endif

namespace fptest {

long processId() {
#ifdef _WIN32
  return static_cast<long>(::_getpid());
#else
  return static_cast<long>(::getpid());
#endif
}

std::string joinNative(const std::string& directory, const std::string& relative) {
  std::filesystem::path joined = std::filesystem::path(directory) / relative;
  joined.make_preferred();
  return joined.string();
}

bool isUnder(const std::string& root, const std::string& path) {
  if (root.empty() || path.size() < root.size()) return false;
  if (path.compare(0, root.size(), root) != 0) return false;
  if (path.size() == root.size()) return true;
  const char next = path[root.size()];
  return next == '/' || next == '\\';
}

std::string jsonQuote(const std::string& text) {
  return fp::Json::string(text).dump();
}

fp::paths::Style styleForPath(const std::string& path) {
  if (path.size() >= 2 && path[1] == ':') return fp::paths::Style::Windows;
  if (path.size() >= 2 && path[0] == '\\' && path[1] == '\\') {
    return fp::paths::Style::Windows;
  }
  return fp::paths::Style::Posix;
}

std::vector<Case>& registry() {
  static std::vector<Case> cases;
  return cases;
}

Registrar::Registrar(const std::string& name, std::function<void()> fn) {
  registry().push_back(Case{name, std::move(fn)});
}

[[noreturn]] void failAt(const char* file, int line, const std::string& what) {
  throw std::runtime_error(std::string(file) + ":" + std::to_string(line) + ": " + what);
}

std::string tempDir(const std::string& tag) {
  // std::filesystem rather than mkdtemp: mkdtemp lives in the C global
  // namespace on Apple libc but is not guaranteed there by <cstdlib>, and the
  // core is supposed to compile unchanged with MSVC later.
  namespace fs = std::filesystem;
  static std::atomic<unsigned> counter{0};
  std::error_code ec;
  const fs::path base = fs::temp_directory_path(ec);
  if (ec) throw std::runtime_error("temp_directory_path failed");
  for (int attempt = 0; attempt < 100; ++attempt) {
    const fs::path candidate =
        base / ("fp_" + tag + "_" + std::to_string(processId()) + "_" +
                std::to_string(counter.fetch_add(1)));
    if (fs::create_directory(candidate, ec) && !ec) return candidate.string();
  }
  throw std::runtime_error("could not create a temporary directory");
}

void removeDir(const std::string& dir) {
  std::error_code ec;
  std::filesystem::remove_all(dir, ec);
}

}  // namespace fptest
