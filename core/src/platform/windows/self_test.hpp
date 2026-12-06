// FreePlayer Windows host — `--self-test` entry (see self_test.cpp).
#pragma once

namespace fp {
namespace win {

/// Runs the headless host-service checks. Returns a process exit code.
int RunSelfTest();

}  // namespace win
}  // namespace fp
