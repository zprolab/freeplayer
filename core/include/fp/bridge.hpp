// FreePlayer core — bridge dispatch (the C++ equivalent of BridgeCore.swift).
//
// A method registry plus one-shot call semantics. It is deliberately free of
// transport concerns: the host feeds it {method, args} and forwards the reply.
// The Swift shell's BridgeCore.swift had exactly this shape so the migration
// keeps one mental model.
#pragma once

#include <functional>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

#include "fp/json.hpp"

namespace fp {
namespace bridge {

/// Thrown by a handler to reject a bridge call. The message is what the
/// renderer sees as `Error(message)`; the JS side never sees a stack.
class Reject : public std::runtime_error {
 public:
  explicit Reject(const std::string& message) : std::runtime_error(message) {}
};

/// Thrown for arguments the method cannot accept (missing/wrong type/range).
class BadArgs : public Reject {
 public:
  explicit BadArgs(const std::string& message) : Reject(message) {}
};

/// Completion of one bridge call. Called exactly once. `error` non-empty means
/// the call was rejected; `result` is ignored in that case.
using Done = std::function<void(Json result, std::string error)>;

class Dispatcher {
 public:
  using Handler = std::function<Json(const Json& args)>;
  /// Long-running methods (import, loudness sweeps, cover reads) must not block
  /// the caller's thread: the host invokes them from its UI thread through the
  /// C ABI, and the core replies later from a worker.
  using AsyncHandler = std::function<void(const Json& args, Done done)>;

  void add(const std::string& method, Handler handler);
  void addAsync(const std::string& method, AsyncHandler handler);
  bool has(const std::string& method) const;
  bool isAsync(const std::string& method) const;
  std::vector<std::string> methods() const;

  /// Run one call. Returns false and fills *error when the method is unknown or
  /// the handler rejects/throws before going async. Unknown methods use the
  /// same `not implemented: <method>` text as BridgeCore.swift so existing
  /// error paths keep working. For async methods the handler may call `done`
  /// after this function has returned.
  bool dispatch(const std::string& method, const Json& args, Done done,
                std::string* error) const;

  /// Convenience for tests and synchronous handlers: dispatch() with an
  /// immediately available result.
  bool invoke(const std::string& method, const Json& args, Json* reply,
              std::string* error) const;

 private:
  std::map<std::string, Handler> handlers_;
  std::map<std::string, AsyncHandler> asyncHandlers_;
};

// ── argument helpers ─────────────────────────────────────────────────────────
// The bridge wire format is a positional array. These helpers keep handlers
// short and make type errors explicit instead of silently defaulting.

const Json& arg(const Json& args, size_t index);  // shared null when missing
Json requireArg(const Json& args, size_t index, const char* what);

int64_t argInt(const Json& args, size_t index, int64_t fallback = 0);
double argDouble(const Json& args, size_t index, double fallback = 0.0);
std::string argString(const Json& args, size_t index, const std::string& fallback = "");
bool argBool(const Json& args, size_t index, bool fallback = false);

/// First argument must be an object (most bridge calls pass one payload).
Json requireObjectArg(const Json& args, size_t index, const char* what);

}  // namespace bridge
}  // namespace fp
