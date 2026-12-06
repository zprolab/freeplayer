#include <cstdio>
#include <exception>
#include <string>

#include "test_util.hpp"

int main(int argc, char** argv) {
  // Optional substring filter: `fp_tests <name-fragment>` runs only matching
  // cases. Keeps debugging a single failure from paying for the whole suite.
  const char* filter = argc > 1 ? argv[1] : nullptr;
  auto& cases = fptest::registry();
  int failed = 0;
  int ran = 0;
  for (const auto& test : cases) {
    if (filter != nullptr && test.name.find(filter) == std::string::npos) continue;
    ++ran;
    std::printf("RUN   %s\n", test.name.c_str());
    std::fflush(stdout);  // a hung test must still name itself in CI logs
    try {
      test.fn();
      std::printf("PASS  %s\n", test.name.c_str());
    } catch (const std::exception& e) {
      ++failed;
      std::printf("FAIL  %s\n      %s\n", test.name.c_str(), e.what());
    } catch (...) {
      ++failed;
      std::printf("FAIL  %s\n      unknown exception\n", test.name.c_str());
    }
    std::fflush(stdout);
  }
  std::printf("\n%d passed, %d failed, %d total\n", ran - failed, failed, ran);
  return failed == 0 ? 0 : 1;
}
