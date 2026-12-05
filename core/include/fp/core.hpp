// FreePlayer core — process-wide facade.
//
// One Core owns the Library (two SQLite databases), the bridge dispatcher and
// the host's event sink. The C ABI in fp/core.h is a thin wrapper over it so
// that Swift (today) and Win32 (later) share the same object graph.
#pragma once

#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "fp/bridge.hpp"
#include "fp/json.hpp"

namespace fp {

class Library;
class WorkerPool;
namespace paths {
struct LibraryPolicy;
}

class Core {
 public:
  using EventSink = std::function<void(const std::string& channel, const Json& payload)>;

  static Core& instance();

  Core(const Core&) = delete;
  Core& operator=(const Core&) = delete;

  /// config keys: config_db, library_dir, platform, app_support,
  /// allowed_import_modes, verbose. See fp/core.h.
  bool start(const Json& config, std::string* error);
  void stop();
  bool ready() const;

  Library& library() { return *library_; }
  const Json& config() const { return config_; }

  void setEventSink(EventSink sink);
  /// Fire an outbound event (eq sync, playback control, ...). No-op before a
  /// sink is installed.
  void emit(const std::string& channel, const Json& payload);

  /// Methods the core owns today (registered in core.cpp). The host registers
  /// exactly these and keeps its own fallback for the rest.
  Json methods() const;
  bool hasMethod(const std::string& method) const;

  /// Dispatch one bridge call. `done` is called exactly once: immediately for
  /// synchronous methods, later from a worker for asynchronous ones.
  bool invoke(const std::string& method, const Json& args, bridge::Done done,
              std::string* error) const;

  /// Run work off the host's UI thread. Used by async bridge handlers.
  void postTask(std::function<void()> task);

  /// Append one diagnostics line (rotation + enable flag handled here). Hosts
  /// also call this for their own log lines via fp_core_diagnostic, so a single
  /// writer owns the file and its rotation.
  void diagnosticLog(const std::string& message);
  /// Append to a per-feature channel file in the diagnostics directory.
  void diagnosticChannel(const std::string& channel, const std::string& message);
  std::string diagnosticsPath() const;
  std::string diagnosticsDir() const;

  // ── path policy / trusted scan roots (platform-neutral, platform-dispatched)
  /// Containment + symlink-trust check using the current library root. The
  /// canonicalizer comes from fp/platform.hpp, so Windows will plug its own
  /// GetFinalPathNameByHandleW implementation without touching this code.
  bool isPathInLibrary(const std::string& path) const;
  /// Audio-extension allowlist (paths::LibraryPolicy::isAudioFile).
  bool isAudioPath(const std::string& path) const;
  /// Directories a file picker handed to the app in this session; importFiles
  /// requires every source file to live under one (S7).
  void addTrustedScanRoot(const std::string& root);
  bool isTrustedScanRoot(const std::string& path) const;
  /// "%s/tracks.db" containment: the import pipeline needs the current library
  /// root without a DB round trip.
  std::string libraryRoot() const;

  /// Repoint the tracks database at <library_dir>/tracks.db. Returns false and
  /// sets *error when the directory is empty or the database cannot open.
  bool setLibraryDir(const std::string& libraryDir, std::string* error);

  /// Platform/import-mode capabilities handed to the method layer.
  std::string platformId() const;
  bool allowsImportMode(const std::string& mode) const;

 private:
  Core();
  ~Core();

  void registerMethods();

  paths::LibraryPolicy makePolicy() const;

  bool started_ = false;
  std::unique_ptr<Library> library_;
  std::unique_ptr<WorkerPool> workers_;
  bridge::Dispatcher dispatcher_;
  EventSink events_;
  Json config_ = Json::object();

  std::string libraryRoot_;
  std::string pluginDir_;
  std::string diagnosticsDir_;
  mutable std::mutex trustedMutex_;
  std::vector<std::string> trustedRoots_;
  mutable std::mutex policyMutex_;
  /// Guards libraryRoot_: setLibraryDir() writes it from the host thread while
  /// async handlers on the worker pool build a LibraryPolicy from it. Leaf
  /// mutex: code holding it must not call into Library or take policyMutex_.
  mutable std::mutex rootMutex_;
};

}  // namespace fp
