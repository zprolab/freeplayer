#include "test_util.hpp"

#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>
#include <unistd.h>

namespace fptest {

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
        base / ("fp_" + tag + "_" + std::to_string(::getpid()) + "_" +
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
