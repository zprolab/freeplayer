// FreePlayer core — canonicalizer helper.
//
// The paths module owns the *policy* (containment, trust table, relative
// paths); resolving links is a platform mechanism, so this helper is a thin
// dispatch onto fp::platform::canonicalize (realpath on POSIX,
// GetFinalPathNameByHandleW on Windows). Keeping the implementation in the
// platform layer is what lets the same policy code run on every host — this
// file contains no OS headers.

#include "fp/paths.hpp"

#include "fp/platform.hpp"

namespace fp {
namespace paths {

std::string canonicalizePosix(const std::string& path) {
  return platform::canonicalize(path);
}

}  // namespace paths
}  // namespace fp
