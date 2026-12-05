// FreePlayer core — platform-implementation dispatch.
//
// The core is platform-neutral: every operation whose *semantics* differ per OS
// is declared here and implemented once per platform under src/platform/<os>/.
// The build compiles the implementation matching the target, so callers never
// contain an #ifdef and a new host only adds a file.
//
// What belongs here (and what does not):
//   * here: symlink creation/inspection (POSIX symlink vs Win32 reparse point /
//     mandatory privilege), path canonicalisation (realpath vs
//     GetFinalPathNameByHandleW), monotonic clocks.
//   * NOT here: dialogs, tray, media keys, WebView, decoders. Those are host
//     responsibilities and are dispatched through the same rule but from the
//     C ABI (the host supplies them), not from this header.
#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace fp {
namespace platform {

/// Path separator for the current target ("/" or "\\").
char separator();

/// True when the path is absolute under the target's rules.
bool isAbsolute(const std::string& path);

/// Canonicalise an existing path: resolve every symlink/reparse point and
/// normalise separators/case. Returns the input normalised when it cannot be
/// resolved (e.g. the file does not exist yet).
std::string canonicalize(const std::string& path);

/// Create a symbolic link at `linkPath` pointing at `target`.
/// POSIX: symlink(2). Windows: CreateSymbolicLinkW; fails with a clear error
/// when the process lacks SeCreateSymbolicLinkPrivilege (the import pipeline
/// then falls back to copy — that policy lives in the caller).
bool createSymlink(const std::string& linkPath, const std::string& target,
                   std::string* error);

/// True when `path` itself is a symlink/reparse point (does not follow it).
bool isSymlink(const std::string& path);

/// Target of a symlink as stored on disk (not resolved further). Empty when
/// `path` is not a link or cannot be read.
std::string symlinkTarget(const std::string& path);

/// Resolve a host name to numeric addresses (IPv4/IPv6 as printable text).
/// Used by the HTTP SSRF policy before the request is handed to the host
/// transport; the policy rejects loopback/private/link-local addresses.
bool resolveHost(const std::string& host, std::vector<std::string>* addresses);

/// Local wall-clock timestamp for log lines ("YYYY-MM-DD HH:MM:SS").
std::string logTimestamp();

/// UTC timestamp for diagnostics lines ("YYYY-MM-DDTHH:MM:SSZ").
std::string utcTimestamp();

/// Monotonic milliseconds for scan deadlines and diagnostics.
int64_t nowMillis();

}  // namespace platform
}  // namespace fp
