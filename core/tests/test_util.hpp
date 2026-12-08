// Tiny test harness for the core. No third-party dependency: doctest-style
// frameworks would be a build-time dependency for every contributor, and the
// core is supposed to stay dependency-free (D9). Registration is by static
// initialiser so the four porting tracks can add *_test.cpp files without ever
// touching a shared registry.
#pragma once

#include <functional>
#include <sstream>
#include <string>
#include <type_traits>
#include <utility>
#include <vector>

#include "fp/paths.hpp"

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

/// Render one value for a failure message when it supports operator<<, and fall
/// back to a neutral placeholder otherwise. Equality failures (paths, numbers)
/// are much easier to diagnose with both sides printed.
template <typename T, typename = void>
struct IsStreamable : std::false_type {};
template <typename T>
struct IsStreamable<
    T, std::void_t<decltype(std::declval<std::ostream&>() << std::declval<const T&>())>>
    : std::true_type {};

template <typename T>
std::string describe(const T& value) {
  if constexpr (IsStreamable<T>::value) {
    std::ostringstream out;
    out << value;
    return out.str();
  } else {
    return std::string("<unprintable>");
  }
}

struct EqualityFailure {
  std::string message;
  template <typename A, typename B>
  EqualityFailure(const char* lhsText, const char* rhsText, const A& lhs, const B& rhs)
      : message(std::string(lhsText) + " == " + rhsText + " (left=" + describe(lhs) +
                ", right=" + describe(rhs) + ")") {}
};

template <typename A, typename B>
void checkEqual(const char* file, int line, const char* lhsText, const char* rhsText,
                const A& lhs, const B& rhs) {
  if (!(lhs == rhs)) {
    failAt(file, line, EqualityFailure(lhsText, rhsText, lhs, rhs).message);
  }
}

/// Create a unique temporary directory (removed recursively by removeDir).
std::string tempDir(const std::string& tag);
void removeDir(const std::string& dir);

/// Process id as a decimal-free integer. The tests only use it to make temp
/// names unique per process; POSIX spells it getpid(), Windows _getpid().
long processId();

/// Join a directory and a '/'-spelled relative child using the host separator.
/// Test fixtures take relative paths with '/' (readable and same on every host);
/// the core always emits native separators, so expectations must be native too.
std::string joinNative(const std::string& directory, const std::string& relative);

/// JSON-encode one string as a quoted literal, escapes included. Tests that
/// build a bridge payload by hand must go through this: a Windows path contains
/// backslashes, which are not legal inside a JSON string without escaping
/// ("invalid escape character at offset 6").
std::string jsonQuote(const std::string& text);

/// True when `path` is `root` itself or a child of it (either separator).
bool isUnder(const std::string& root, const std::string& path);

/// Path grammar implied by a spelling: drive/UNC paths are the Windows grammar,
/// everything else POSIX. Tests build a policy by hand (they do not start the
/// core), so they have to pick the grammar the same way Library does.
fp::paths::Style styleForPath(const std::string& path);

}  // namespace fptest

#define FP_TEST(name)                                              \
  static void fp_test_##name();                                    \
  static ::fptest::Registrar fp_reg_##name(#name, fp_test_##name); \
  static void fp_test_##name()

#define FP_CHECK(cond)                                    \
  do {                                                    \
    if (!(cond)) ::fptest::failAt(__FILE__, __LINE__, #cond); \
  } while (0)

#define FP_CHECK_EQ(a, b) \
  ::fptest::checkEqual(__FILE__, __LINE__, #a, #b, (a), (b))
