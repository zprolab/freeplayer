// Tiny test harness for the core. No third-party dependency: doctest-style
// frameworks would be a build-time dependency for every contributor, and the
// core is supposed to stay dependency-free (D9). Registration is by static
// initialiser so the four porting tracks can add *_test.cpp files without ever
// touching a shared registry.
#pragma once

#include <functional>
#include <string>
#include <vector>

namespace fptest {

struct Case {
  std::string name;
  std::function<void()> fn;
};

std::vector<Case>& registry();

struct Registrar {
  Registrar(const std::string& name, std::function<void()> fn);
};

[[noreturn]] void failAt(const char* file, int line, const std::string& what);

/// Create a unique temporary directory (removed recursively by removeDir).
std::string tempDir(const std::string& tag);
void removeDir(const std::string& dir);

}  // namespace fptest

#define FP_TEST(name)                                              \
  static void fp_test_##name();                                    \
  static ::fptest::Registrar fp_reg_##name(#name, fp_test_##name); \
  static void fp_test_##name()

#define FP_CHECK(cond)                                    \
  do {                                                    \
    if (!(cond)) ::fptest::failAt(__FILE__, __LINE__, #cond); \
  } while (0)

#define FP_CHECK_EQ(a, b)                                                    \
  do {                                                                       \
    const auto& _fp_va = (a);                                                \
    const auto& _fp_vb = (b);                                                \
    if (!(_fp_va == _fp_vb))                                                 \
      ::fptest::failAt(__FILE__, __LINE__, std::string(#a) + " == " + #b);   \
  } while (0)
