// FreePlayer fp_devhost — the bridge half of the headless host.
//
// The renderer talks to `window.freeplayer`; the injected script (shimScript()
// below) turns every call into a POST to <base>/__fp_bridge. This class owns
// the two ways a method can be answered:
//
//   1. The portable core owns it (`fp_core_has_method`), so it goes through
//      fp_core_invoke. Some of those methods reply later from a core worker
//      (importFiles, scanDirectory, getCover, resetTrackFromFile), so the
//      caller blocks on a mutex + condition variable until the reply arrives.
//   2. The method is host-only in the shipped app (dialogs, tray, network,
//      lyrics file I/O, diagnostics). The dev host answers the subset a
//      headless page needs with a minimal, honest implementation; anything
//      that would need a real platform surface returns the same "empty" shape
//      the renderer already handles (see hostMethod()).
#pragma once

#include <atomic>
#include <cstdint>
#include <string>

namespace devhost {

class BridgeTransport {
 public:
  /// `shimSource` is the platform-neutral shim (core/bridge/fp-shim.js) read
  /// by main() at process start. The transport owns only the devhost prelude:
  /// the shim itself is shared byte-for-byte with the Apple/Chromium hosts.
  BridgeTransport(std::string baseUrl, std::string appSupport,
                  std::string libraryDir, std::string shimSource);

  /// Invoke one renderer bridge call. On success writes the reply JSON text to
  /// *replyJson (never empty); on failure writes a message to *error.
  bool invoke(const std::string& method, const std::string& argsJson,
              std::string* replyJson, std::string* error);

  /// The document-start script: the devhost prelude (`window.__FP_SHELL` +
  /// `window.__FP_HTTP_BRIDGE`) followed by core/bridge/fp-shim.js verbatim.
  /// The prelude carries the base URL, which only exists after the server has
  /// bound a port, so it is assembled here rather than in the shim file.
  std::string shimScript() const;

 private:
  bool hostMethod(const std::string& method, const std::string& argsJson,
                  std::string* replyJson, std::string* error);

  /// Diagnostics sink (host-only logDiagnostic) — appended to a file instead of
  /// a UI panel so a failed smoke run can show what the page reported.
  bool appendDiagnostic(const std::string& line, std::string* error);
  std::string diagnosticsPath() const;

  std::string baseUrl_;
  std::string appSupport_;
  std::string libraryDir_;
  std::string shimSource_;
  std::atomic<int64_t> playSessionCounter_{0};
};

}  // namespace devhost
