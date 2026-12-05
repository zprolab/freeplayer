#include <cstdio>
#include <exception>
#include <string>

#include "test_util.hpp"

int main() {
  auto& cases = fptest::registry();
  int failed = 0;
  for (const auto& test : cases) {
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
  }
  std::printf("\n%d passed, %d failed, %zu total\n",
              static_cast<int>(cases.size()) - failed, failed, cases.size());
  return failed == 0 ? 0 : 1;
}
