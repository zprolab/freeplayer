#include "fp/log.hpp"

#include "fp/platform.hpp"

#include <cstdio>
#include <ctime>
#include <mutex>
#include <string>

namespace fp {
namespace log {
namespace {

std::mutex& mutex() {
  static std::mutex m;
  return m;
}

struct State {
  std::string path;
  bool verbose = false;
};

State& state() {
  static State s;
  return s;
}

std::string timestamp() { return platform::logTimestamp(); }

}  // namespace

void setFile(const std::string& path) {
  std::lock_guard<std::mutex> lock(mutex());
  state().path = path;
}

void setVerbose(bool verbose) {
  std::lock_guard<std::mutex> lock(mutex());
  state().verbose = verbose;
}

bool enabled() {
  std::lock_guard<std::mutex> lock(mutex());
  return !state().path.empty();
}

void line(const std::string& tag, const std::string& message) {
  std::lock_guard<std::mutex> lock(mutex());
  State& s = state();
  if (s.path.empty()) return;
  std::FILE* file = std::fopen(s.path.c_str(), "a");
  if (file == nullptr) return;
  std::fprintf(file, "%s [%s] %s\n", timestamp().c_str(), tag.c_str(), message.c_str());
  std::fclose(file);
}

}  // namespace log
}  // namespace fp
