// FreePlayer core — facade + bridge method registration.
//
// This file is the C++ counterpart of the Swift fp layer (FPBridge.swift and
// FPBridge+*.swift). It registers only the methods whose semantics live
// entirely in the databases; anything that needs a native dialog, a decoder,
// an image codec, a filesystem side effect or the tray stays in the Swift host
// for now and is migrated in a later step. The host asks the core which methods
// it owns (fp_core_methods_json) and keeps its own handler for the rest, so a
// domain can move over one commit at a time without a flag day.

#include "fp/core.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "fp/import.hpp"
#include "fp/library.hpp"
#include "fp/log.hpp"
#include "fp/loudness.hpp"
#include "fp/media.hpp"
#include "fp/net.hpp"
#include "fp/paths.hpp"
#include "fp/platform.hpp"
#include "worker_pool.hpp"

namespace fp {
namespace {

std::string joinPath(const std::string& directory, const std::string& name) {
  if (directory.empty()) return name;
  if (directory.back() == '/' || directory.back() == '\\') return directory + name;
  return directory + platform::separator() + name;
}

std::string parentDir(const std::string& path) {
  const size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? std::string(".") : path.substr(0, slash);
}

void ensureDirectory(const std::string& dir) {
  std::error_code ec;
  std::filesystem::create_directories(dir, ec);
}

/// How the Swift bridge turned an arbitrary JSON value into the TEXT stored in
/// the settings table (FPBridge.swift:78):
///   `d["value"] as? String ?? "\(d["value"] ?? "")"`.
/// Renderer values are strings, numbers and booleans; "true"/"false" and the
/// shortest numeric spelling are what that interpolation produced.
std::string settingText(const Json& value) {
  if (value.isString()) return value.asString();
  if (value.isBool()) return value.asBool() ? "true" : "false";
  if (value.isInteger()) return std::to_string(value.asInt64());
  if (value.isNumber()) return value.dump();
  return std::string();
}

bool isPlainSettingKey(const std::string& key) {
  static const char* kPlain[] = {
      "volume", "tray_enabled", "tray_notify", "start_hidden",
      "start_on_boot", "default_volume", "default_visualizer",
      "dynamic_volume", "mono_font", "ui_mode", "sidebar_collapsed",
  };
  for (const char* candidate : kPlain) {
    if (key == candidate) return true;
  }
  return key.rfind("plugin.", 0) == 0 || key.rfind("plugin_perms_", 0) == 0 ||
         key.rfind("plugin_seen_", 0) == 0 || key.rfind("meta.", 0) == 0;
}

}  // namespace

Core& Core::instance() {
  static Core core;
  return core;
}

Core::Core() = default;
Core::~Core() = default;

void Core::postTask(std::function<void()> task) {
  if (workers_) workers_->post(std::move(task));
}

bool Core::start(const Json& config, std::string* error) {
  if (started_) return true;
  config_ = config;

  const std::string configDb = config.getString("config_db");
  if (configDb.empty()) {
    if (error != nullptr) *error = "config_db is required";
    return false;
  }

  const std::string appSupport = config.getString("app_support");
  if (!appSupport.empty()) {
    const std::string logDir = joinPath(appSupport, "logs");
    ensureDirectory(appSupport);
    ensureDirectory(logDir);
    log::setFile(joinPath(logDir, "core.log"));
  }
  log::setVerbose(config.getBool("verbose", false));

  library_ = std::make_unique<Library>();
  if (!library_->openConfig(configDb, error)) return false;

  // The tracks database follows the library; before the user picks one it
  // lives next to the config database, exactly like Database.defaultTracksDbPath.
  const std::string libraryDir = config.getString("library_dir");
  {
    std::lock_guard<std::mutex> rootLock(rootMutex_);
    libraryRoot_ = libraryDir;
  }
  if (!libraryDir.empty()) {
    if (!library_->switchTracks(libraryDir, error)) return false;
  } else {
    std::string tracksDb = config.getString("tracks_db");
    if (tracksDb.empty()) tracksDb = joinPath(parentDir(configDb), "tracks.db");
    if (!library_->openTracks(tracksDb, error)) return false;
    library_->migrateLegacyTracks();
  }

  // Async methods (import, reset-from-file, cover reads) run here, never on
  // the host's UI thread. Four is enough for the bridge's concurrency and keeps
  // memory small on a player that is expected to stay open all day.
  unsigned cores = std::thread::hardware_concurrency();
  if (cores == 0) cores = 2;
  workers_ = std::make_unique<WorkerPool>(std::min<unsigned>(cores, 4));

  // Plugin directory: platform-specific location chosen by the host
  // (Application Support/FreePlayer/plugins on macOS, %APPDATA% on Windows).
  diagnosticsDir_ = config.getString("diagnostics_dir");

  pluginDir_ = config.getString("plugins_dir");
  if (pluginDir_.empty() && !appSupport.empty()) {
    pluginDir_ = joinPath(joinPath(appSupport, "FreePlayer"), "plugins");
  }
  if (!pluginDir_.empty()) ensureDirectory(pluginDir_);

  // Paths.symlinkBackfill(): libraries imported before the symlink trust table
  // existed have no record, so their tracks would silently stop streaming.
  // One-shot, guarded by the same settings marker the Swift code used.
  if (library_->getSetting("symlink_backfill_done").isNull()) {
    const Json rows = library_->getAllTracks("", "imported_at", "ASC");
    int64_t recorded = 0;
    for (size_t i = 0; i < rows.size(); ++i) {
      const std::string path = rows.at(i).getString("file_path");
      if (path.empty() || !platform::isSymlink(path)) continue;
      const std::string resolved = platform::canonicalize(path);
      if (!resolved.empty() && library_->recordSymlink(path, resolved)) ++recorded;
    }
    library_->setSetting("symlink_backfill_done", "1");
    log::line("core", "symlink backfill recorded " + std::to_string(recorded));
  }

  registerMethods();
  started_ = true;
  log::line("core", "started: config=" + configDb + " tracks=" + library_->tracksPath());
  return true;
}

void Core::stop() {
  if (!started_) return;
  started_ = false;
  // Drain first: a running import holds a reference to the Library, so closing
  // the databases before the pool is empty would free connections under it
  // (the Swift shell waited on its import DispatchGroup for the same reason).
  if (workers_) {
    workers_->stop();
    workers_.reset();
  }
  dispatcher_ = bridge::Dispatcher();
  if (library_) library_->closeAll();
  library_.reset();
  log::line("core", "stopped");
}

bool Core::ready() const { return started_ && library_ != nullptr; }

void Core::setEventSink(EventSink sink) { events_ = std::move(sink); }

void Core::emit(const std::string& channel, const Json& payload) {
  if (events_) events_(channel, payload);
}

Json Core::methods() const {
  Json list = Json::array();
  for (const auto& name : dispatcher_.methods()) list.push(Json::string(name));
  return list;
}

bool Core::hasMethod(const std::string& method) const { return dispatcher_.has(method); }

bool Core::invoke(const std::string& method, const Json& args,
                  bridge::Done done, std::string* error) const {
  return dispatcher_.dispatch(method, args, std::move(done), error);
}

std::string Core::libraryRoot() const {
  std::lock_guard<std::mutex> lock(rootMutex_);
  return libraryRoot_;
}

std::string Core::diagnosticsPath() const {
  if (diagnosticsDir_.empty()) return std::string();
  return (std::filesystem::path(diagnosticsDir_) / "freeplayer-diagnostics.log").string();
}

std::string Core::diagnosticsDir() const { return diagnosticsDir_; }

namespace {

bool diagnosticsEnabled(Library& library) {
  const Json enabled = library.getSetting("diagnostics_enabled");
  return enabled.isString() &&
         (enabled.asString() == "1" || enabled.asString() == "true");
}

/// Single writer for every diagnostics file: serialize all hosts and all
/// channels, rotate at 20 MiB, append an ISO-8601 stamped line. This is the
/// implementation the Swift DebugLog shim and fp_core_diagnostic* wrap, so the
/// enable flag and the lock cannot diverge between writers.
void appendDiagnostic(const std::string& directory, const std::string& filename,
                      const std::string& message) {
  static std::mutex diagnosticsMutex;
  std::lock_guard<std::mutex> lock(diagnosticsMutex);
  std::error_code ec;
  std::filesystem::create_directories(directory, ec);
  const std::filesystem::path target = std::filesystem::path(directory) / filename;
  const auto size = std::filesystem::file_size(target, ec);
  if (!ec && size > 20u * 1024u * 1024u) {
    const std::filesystem::path backup =
        std::filesystem::path(directory) / (filename + ".old");
    std::filesystem::remove(backup, ec);
    std::filesystem::rename(target, backup, ec);
  }
  std::ofstream file(target, std::ios::app);
  if (!file) return;
  file << "[" << platform::utcTimestamp() << "] " << message << "\n";
}

}  // namespace

void Core::diagnosticLog(const std::string& message) {
  if (!library_ || diagnosticsDir_.empty() || !diagnosticsEnabled(*library_)) return;
  appendDiagnostic(diagnosticsDir_, "freeplayer-diagnostics.log", message);
}

void Core::diagnosticChannel(const std::string& channel, const std::string& message) {
  if (!library_ || diagnosticsDir_.empty() || !diagnosticsEnabled(*library_)) return;
  std::string safe;
  for (char c : channel) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '-' || c == '_';
    if (ok && safe.size() < 48) safe.push_back(c);
  }
  if (safe.empty()) safe = "host";
  appendDiagnostic(diagnosticsDir_, safe + ".log", message);
}

paths::LibraryPolicy Core::makePolicy() const {
  paths::LibraryPolicy policy;
  policy.libraryRoot = libraryRoot();
  policy.style = platformId() == "windows" ? paths::Style::Windows : paths::Style::Posix;
  // Platform dispatch: the POSIX/Win32 file supplies realpath /
  // GetFinalPathNameByHandleW; the policy logic itself stays portable.
  policy.canonicalize = &platform::canonicalize;
  if (library_) {
    Library* library = library_.get();
    policy.recordedSymlinkTarget = [library](const std::string& path) {
      const Json target = library->symlinkTarget(path);
      return target.isString() ? target.asString() : std::string();
    };
  }
  return policy;
}

bool Core::isPathInLibrary(const std::string& path) const {
  if (!library_ || path.empty()) return false;
  std::lock_guard<std::mutex> lock(policyMutex_);
  return makePolicy().isPathInLibrary(path);
}

bool Core::isAudioPath(const std::string& path) const {
  std::lock_guard<std::mutex> lock(policyMutex_);
  return makePolicy().isAudioFile(path);
}

void Core::addTrustedScanRoot(const std::string& root) {
  if (root.empty()) return;
  const std::string normalized = paths::normalize(
      root, platformId() == "windows" ? paths::Style::Windows : paths::Style::Posix);
  std::lock_guard<std::mutex> lock(trustedMutex_);
  for (const auto& existing : trustedRoots_) {
    if (existing == normalized) return;
  }
  trustedRoots_.push_back(normalized);
  if (trustedRoots_.size() > 128) trustedRoots_.erase(trustedRoots_.begin());
}

bool Core::isTrustedScanRoot(const std::string& path) const {
  if (path.empty()) return false;
  const bool windows = platformId() == "windows";
  const std::string normalized = paths::normalize(path, windows ? paths::Style::Windows : paths::Style::Posix);
  const std::string sep(1, platform::separator());
  std::lock_guard<std::mutex> lock(trustedMutex_);
  for (const auto& root : trustedRoots_) {
    if (normalized == root) return true;
    if (root == sep) return true;
    if (normalized.size() > root.size() &&
        normalized.compare(0, root.size(), root) == 0 &&
        normalized[root.size()] == platform::separator()) {
      return true;
    }
  }
  return false;
}

bool Core::setLibraryDir(const std::string& libraryDir, std::string* error) {
  if (libraryDir.empty()) {
    if (error != nullptr) *error = "library directory is empty";
    return false;
  }
  if (!library_) {
    if (error != nullptr) *error = "core not started";
    return false;
  }
  if (!library_->switchTracks(libraryDir, error)) return false;
  // Persist it: the renderer cannot set library_dir through the bridge, the
  // host is the only writer, and the next launch reads it back.
  library_->setSetting("library_dir", libraryDir);
  {
    std::lock_guard<std::mutex> rootLock(rootMutex_);
    libraryRoot_ = libraryDir;
  }
  return true;
}

std::string Core::platformId() const { return config_.getString("platform", "unknown"); }

bool Core::allowsImportMode(const std::string& mode) const {
  const Json& modes = config_["allowed_import_modes"];
  if (!modes.isArray() || modes.size() == 0) {
    // Default matches PlatformBridge.swift:53 (copy + symlink).
    return mode == "copy" || mode == "symlink";
  }
  for (size_t i = 0; i < modes.size(); ++i) {
    if (modes.at(i).isString() && modes.at(i).asString() == mode) return true;
  }
  return false;
}

void Core::registerMethods() {
  using bridge::argInt;
  using bridge::argString;
  using bridge::requireObjectArg;
  Library& library = *library_;

  // ── settings / setup (FPBridge.swift:21-100) ──────────────────────────────
  dispatcher_.add("getSetting", [&library](const Json& args) {
    return library.getSetting(argString(args, 0));
  });

  dispatcher_.add("setSetting", [this, &library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "setSetting");
    const std::string key = payload.getString("key");
    if (key.empty()) return Json::boolean(false);
    // Trust anchor: the library directory is native-only (FPBridge.swift:35).
    if (key == "library_dir") return Json::boolean(false);

    const Json& rawValue = payload["value"];
    if (key == "import_mode") {
      // iOS sandbox cannot symlink out of the container — copy only
      // (FPBridge.swift:36-42); the capability comes from the host config.
      const std::string mode = settingText(rawValue);
      if (!allowsImportMode(mode)) return Json::boolean(false);
      return Json::boolean(library.setSetting(key, mode));
    }
    if (key == "visualizer_quality") {
      // The tier picks the analyser fftSize, so only the three known values
      // may be stored (FPBridge.swift:43-51).
      const std::string tier = settingText(rawValue);
      if (tier != "reactive" && tier != "balanced" && tier != "precise") {
        return Json::boolean(false);
      }
      return Json::boolean(library.setSetting(key, tier));
    }
    if (key == "dynamic_volume_target") {
      // The renderer computes gain as target − measured LUFS; an
      // out-of-range value would be clamped twice or become NaN and mute the
      // graph. One canonical range (FPBridge.swift:52-62).
      const std::string raw = settingText(rawValue);
      char* end = nullptr;
      const double level = std::strtod(raw.c_str(), &end);
      if (end == nullptr || *end != '\0' || !std::isfinite(level) || level < -30.0 ||
          level > -6.0) {
        return Json::boolean(false);
      }
      return Json::boolean(library.setSetting(key, raw));
    }
    if (!isPlainSettingKey(key)) return Json::boolean(false);
    return Json::boolean(library.setSetting(key, settingText(rawValue)));
  });

  dispatcher_.add("isSetup", [&library](const Json&) {
    const Json dir = library.getSetting("library_dir");
    Json reply = Json::object();
    reply.set("setup", Json::boolean(!dir.isNull()));
    reply.set("libraryDir", dir);
    return reply;
  });

  // ── tracks (FPBridge+Tracks.swift:10-64) ─────────────────────────────────
  // deleteTrack / resetTrackFromFile stay in Swift for now: they delete shared
  // album covers from disk and re-run AVFoundation extraction.
  dispatcher_.add("getTracks", [&library](const Json& args) {
    const Json params = args.at(0).isObject() ? args.at(0) : Json::object();
    const std::string search = params.getString("search");
    const std::string sortBy = params.getString("sortBy", "imported_at");
    const std::string sortDir = params.getString("sortDir", "DESC");
    return library.getAllTracks(search, sortBy, sortDir);
  });

  dispatcher_.add("getTrack", [&library](const Json& args) {
    return library.getTrack(argInt(args, 0));
  });

  dispatcher_.add("updateTrack", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "updateTrack");
    return Json::boolean(library.updateTrack(payload));
  });

  dispatcher_.add("deleteTrack", [this](const Json& args) {
    const int64_t trackId = argInt(args, 0);
    const Json track = library_->getTrack(trackId);
    const paths::LibraryPolicy policy = makePolicy();
    const bool deleted = library_->deleteTrack(trackId);
    // S9: an album cover is shared by every track in the directory, so it is
    // only removed when the deleted track was the last reference (and it is
    // still inside the library — a renderer-supplied path must not delete an
    // arbitrary file).
    if (deleted && track.isObject()) {
      const std::string cover = track.getString("cover_path");
      if (!cover.empty() && policy.isPathInLibrary(cover) &&
          library_->countTracksWithCover(cover) == 0) {
        std::error_code ec;
        std::filesystem::remove(cover, ec);
        const std::string coverDir = std::filesystem::path(cover).parent_path().string();
        if (std::filesystem::is_directory(coverDir, ec) &&
            std::filesystem::is_empty(coverDir, ec)) {
          std::filesystem::remove(coverDir, ec);
        }
      }
    }
    return Json::boolean(deleted);
  });

  dispatcher_.add("getTrackCount", [&library](const Json&) {
    return Json::integer(library.trackCount());
  });

  dispatcher_.add("getTotalDuration", [&library](const Json&) {
    return Json::real(library.totalDuration());
  });

  // ── playlists (FPBridge+Playlists.swift:10-78) ───────────────────────────
  dispatcher_.add("getPlaylists", [&library](const Json&) { return library.getPlaylists(); });

  dispatcher_.add("createPlaylist", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "createPlaylist");
    const std::string name = payload.getString("name");
    // Absent description must stay SQL NULL (Swift passed `String?` through);
    // an empty string would make the row's description differ from the Swift
    // writer's. An explicit "" is still stored as "".
    const Json description = payload.has("description") ? payload["description"] : Json();
    const std::string descriptionText = description.isString() ? description.asString() : std::string();
    // Bounds and empty-name checks match FPBridge+Playlists.swift:24-25; the
    // reply is a BARE rowid number or a rejection, never a dict.
    if (name.empty() || name.size() > 512 || descriptionText.size() > 4096) {
      throw bridge::Reject("invalid playlist");
    }
    const int64_t id = library.createPlaylist(name, description);
    if (id <= 0) throw bridge::Reject("could not create playlist");
    return Json::integer(id);
  });

  dispatcher_.add("renamePlaylist", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "renamePlaylist");
    const std::string name = payload.getString("name");
    return Json::boolean(library.renamePlaylist(payload.getInt64("id"),
                                                name.empty() ? Json() : Json::string(name)));
  });

  dispatcher_.add("deletePlaylist", [&library](const Json& args) {
    return Json::boolean(library.deletePlaylist(argInt(args, 0)));
  });

  dispatcher_.add("getPlaylistTracks", [&library](const Json& args) {
    return library.getPlaylistTracks(argInt(args, 0));
  });

  dispatcher_.add("addToPlaylist", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "addToPlaylist");
    return Json::boolean(
        library.addToPlaylist(payload.getInt64("playlistId"), payload.getInt64("trackId")));
  });

  dispatcher_.add("addTracksToPlaylist", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "addTracksToPlaylist");
    const Json& ids = payload["trackIds"];
    if (!ids.isArray() || ids.size() > 10000) return Json::boolean(false);
    return Json::boolean(
        library.addTracksToPlaylist(payload.getInt64("playlistId"), ids));
  });

  dispatcher_.add("setPlaylistTracks", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "setPlaylistTracks");
    const Json& ids = payload["trackIds"];
    if (!ids.isArray() || ids.size() > 10000) return Json::boolean(false);
    return Json::boolean(
        library.setPlaylistTracks(payload.getInt64("playlistId"), ids));
  });

  dispatcher_.add("removeFromPlaylist", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "removeFromPlaylist");
    return Json::boolean(library.removeFromPlaylist(payload.getInt64("playlistId"),
                                                    payload.getInt64("trackId")));
  });

  // ── history / stats (FPBridge+Playback.swift:19-51) ─────────────────────
  // playStart stays in Swift until the tray/Control Center update stops being a
  // platform side effect inside that handler (it calls trackChanged).
  dispatcher_.add("playStart", [this](const Json& args) {
    const int64_t trackId = argInt(args, 0);
    const int64_t session = library_->playStart(trackId);
    // The tray/Control Center update is a host concern, so it travels as an
    // event instead of a direct call (FPBridge+Playback.swift called
    // platformBridge.trackChanged here).
    const Json track = library_->getTrack(trackId);
    if (track.isObject()) emit("track-changed", track);
    return Json::integer(session);
  });

  dispatcher_.add("playEnd", [&library](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "playEnd");
    const double duration = payload.getDouble("durationSeconds");
    const double percentage = payload.getDouble("playPercentage");
    return Json::boolean(library.playEnd(payload.getInt64("sessionId"),
                                         std::isfinite(duration) ? duration : 0.0,
                                         std::isfinite(percentage) ? percentage : 0.0));
  });

  dispatcher_.add("getPlayHistory", [&library](const Json& args) {
    int64_t limit = argInt(args, 0, 50);
    if (limit < 1 || limit > 1000) limit = 50;  // FPBridge+Playback.swift:29-30
    return library.getPlayHistory(limit);
  });

  dispatcher_.add("getStats", [&library](const Json& args) {
    // Only the two known rankings exist, so the renderer cannot inject SQL.
    const std::string metric = argString(args, 0) == "time" ? "time" : "plays";
    return library.getStats(metric);
  });

  dispatcher_.add("queryStats", [&library](const Json& args) {
    const Json params = args.at(0).isObject() ? args.at(0) : Json::object();
    return library.queryStats(params);
  });

  // ── network: SSRF policy in the core, transport from the host ───────────
  dispatcher_.addAsync("httpGetJson", [this](const Json& args, bridge::Done done) {
    const std::string url = argString(args, 0);
    postTask([url, done] { done(net::getJson(url), std::string()); });
  });

  dispatcher_.addAsync("httpGetBase64", [this](const Json& args, bridge::Done done) {
    const std::string url = argString(args, 0);
    postTask([url, done] { done(net::getBase64(url), std::string()); });
  });

  // ── loudness bookkeeping and measurement sweep ──────────────────────────
  dispatcher_.add("loudnessStatus", [&library](const Json&) {
    return library.loudnessStatus();
  });

  // Decoding a track takes hundreds of ms to seconds, so the renderer asks for
  // a small batch and loops (FPBridge+Playback.swift:62-76). The PCM decoder is
  // host-provided (AVFoundation here); the gating and DB bookkeeping are core.
  dispatcher_.addAsync("analyzeLoudness", [this](const Json& args, bridge::Done done) {
    const Json options = args.at(0).isObject() ? args.at(0) : Json::object();
    int64_t limit = options.getInt64("limit", 2);
    if (limit < 1 || limit > 10) limit = 2;
    const bool retryFailed = options.getBool("retryFailed", false);
    const int64_t priorityTrackId = options.getInt64("trackId", 0);
    postTask([this, limit, retryFailed, priorityTrackId, done] {
      try {
        loudness::AnalyzeOptions analyze;
        analyze.limit = limit;
        analyze.retryFailed = retryFailed;
        analyze.priorityTrackId = priorityTrackId;
        done(loudness::analyzePending(*library_, makePolicy(), analyze),
             std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  // ── import pipeline (FPBridge+Import.swift / ImportPipeline.swift) ──────
  // Both methods are asynchronous: they walk directories, decode tags, copy
  // files and insert rows, which must never run on the host's UI thread.
  dispatcher_.addAsync("scanDirectory", [this](const Json& args, bridge::Done done) {
    const std::string dir = argString(args, 0);
    if (!isTrustedScanRoot(dir)) {
      // A renderer-planted path must not make the app enumerate the disk; the
      // Swift handler replied with an empty array (not a rejection).
      log::line("import", "scan rejected (untrusted root): " + dir);
      done(Json::array(), std::string());
      return;
    }
    postTask([dir, done] {
      try {
        const import::ScanResult result = import::scanAudioFiles(dir);
        Json files = Json::array();
        for (const auto& file : result.files) files.push(Json::string(file));
        Json reply = Json::object();
        reply.set("files", std::move(files));
        reply.set("truncated", Json::boolean(result.truncated));
        reply.set("scannedCount", Json::integer(result.scannedCount));
        done(std::move(reply), std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  dispatcher_.addAsync("importFiles", [this](const Json& args, bridge::Done done) {
    // Validate the payload before touching a worker: malformed arguments and
    // files outside a picker-selected root must not reach the importer (S5/S17).
    const Json payload = args.at(0).isObject() ? args.at(0) : Json::object();
    const Json& files = payload["files"];
    bool valid = files.isArray() && files.size() > 0 && files.size() <= 1000;
    std::vector<std::string> paths;
    if (valid) {
      paths.reserve(files.size());
      for (size_t i = 0; i < files.size() && valid; ++i) {
        const Json& entry = files.at(i);
        if (!entry.isString()) {
          valid = false;
          break;
        }
        const std::string path = entry.asString();
        const std::string parent = std::filesystem::path(path).parent_path().string();
        if (!isTrustedScanRoot(parent)) {
          valid = false;
          break;
        }
        paths.push_back(path);
      }
    }
    if (!valid) {
      Json reply = Json::object();
      reply.set("imported", Json::integer(0));
      reply.set("errors", Json::array());
      reply.set("error", Json::string("bad import payload"));
      done(std::move(reply), std::string());
      return;
    }
    const std::string storedLibrary = libraryRoot();
    if (storedLibrary.empty()) {
      Json reply = Json::object();
      reply.set("imported", Json::integer(0));
      reply.set("errors", Json::array());
      reply.set("error", Json::string("library not set"));
      done(std::move(reply), std::string());
      return;
    }
    // The stored preference may name a mode this platform cannot do (the iOS
    // sandbox can only copy); the capability set is authoritative.
    const Json storedMode = library_->getSetting("import_mode");
    const std::string requested = storedMode.isString() ? storedMode.asString() : "copy";
    const std::string effective = allowsImportMode(requested) ? requested : "copy";
    postTask([this, paths = std::move(paths), storedLibrary, effective, done] {
      try {
        const Json reply = import::runImport(*library_, makePolicy(), paths,
                                             storedLibrary, effective);
        done(reply, std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  // ── media: covers and lyrics files (FPBridge+Media.swift) ───────────────
  dispatcher_.addAsync("getCover", [this](const Json& args, bridge::Done done) {
    const std::string path = argString(args, 0);
    if (path.empty() || !isPathInLibrary(path)) {
      done(Json(), std::string());  // null also covers "outside the library"
      return;
    }
    postTask([path, done] {
      try {
        const std::string url = media::coverDataUrl(path);
        done(url.empty() ? Json() : Json::string(url), std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  dispatcher_.add("setLrc", [this](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "setLrc");
    const std::string lrcPath = payload.getString("lrcPath");
    const paths::LibraryPolicy policy = makePolicy();
    return Json::boolean(media::setLrcPath(*library_, policy,
                                           payload.getInt64("trackId"), lrcPath));
  });

  dispatcher_.add("saveLrcContent", [this](const Json& args) {
    const int64_t trackId = argInt(args, 0);
    const std::string content = argString(args, 1);
    const paths::LibraryPolicy policy = makePolicy();
    return media::saveLrcContent(*library_, policy, trackId, content);
  });

  dispatcher_.addAsync("getLrc", [this](const Json& args, bridge::Done done) {
    const int64_t trackId = argInt(args, 0);
    postTask([this, trackId, done] {
      try {
        done(media::getLrc(*library_, makePolicy(), trackId), std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  dispatcher_.addAsync("saveCover", [this](const Json& args, bridge::Done done) {
    const int64_t trackId = argInt(args, 0);
    const std::string base64 = argString(args, 1);
    postTask([this, trackId, base64, done] {
      try {
        done(media::saveCover(*library_, makePolicy(), trackId, base64),
             std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  dispatcher_.add("removeLrc", [this](const Json& args) {
    return Json::boolean(media::removeLrc(*library_, argInt(args, 0)));
  });

  // Re-reading the file's own tags/artwork/lyrics is a metadata parse plus
  // writes: asynchronous, like the Swift handler's global queue.
  dispatcher_.addAsync("resetTrackFromFile", [this](const Json& args, bridge::Done done) {
    const int64_t trackId = argInt(args, 0);
    postTask([this, trackId, done] {
      try {
        done(media::resetTrackFromFile(*library_, makePolicy(), trackId),
             std::string());
      } catch (const std::exception& e) {
        done(Json(), e.what());
      }
    });
  });

  // ── equalizer persistence (FPBridge+EQ.swift) ──────────────────────────
  auto eqKey = [](const char* suffix) { return std::string("eq.") + suffix; };
  auto eqState = [this, eqKey]() {
    Json gains = Json::array();
    const std::string raw = library_->getSetting(eqKey("gains")).isString()
                                ? library_->getSetting(eqKey("gains")).asString()
                                : std::string();
    size_t start = 0;
    while (start <= raw.size()) {
      const size_t comma = raw.find(',', start);
      const std::string piece = raw.substr(start, comma == std::string::npos
                                                      ? std::string::npos
                                                      : comma - start);
      char* end = nullptr;
      const double value = std::strtod(piece.c_str(), &end);
      gains.push(Json::real(end != nullptr && *end == '\0' ? value : 0.0));
      if (gains.size() >= 10) break;
      if (comma == std::string::npos) break;
      start = comma + 1;
    }
    while (gains.size() < 10) gains.push(Json::real(0.0));
    const Json enabledValue = library_->getSetting(eqKey("enabled"));
    const std::string enabledRaw = enabledValue.isString() ? enabledValue.asString() : "0";
    const Json presetValue = library_->getSetting(eqKey("preset"));
    Json state = Json::object();
    state.set("enabled", Json::boolean(enabledRaw == "1" || enabledRaw == "true"));
    state.set("preset", Json::string(presetValue.isString() ? presetValue.asString() : "Flat"));
    state.set("gains", std::move(gains));
    return state;
  };
  auto saveEq = [this, eqKey](const Json& payload, std::string* error) {
    // Three config-DB keys must change together: a tracks-DB transaction would
    // guard nothing (FPBridge+EQ.swift:48-68). A failed write rolls back the
    // whole preset instead of leaving half of it stored.
    std::string gains;
    const Json& values = payload["gains"];
    for (size_t i = 0; i < values.size(); ++i) {
      char buffer[32];
      std::snprintf(buffer, sizeof(buffer), "%.1f", values.at(i).asDouble());
      if (i != 0) gains += ",";
      gains += buffer;
    }
    Library::Transaction transaction(*library_, Library::Transaction::Domain::Config);
    if (!transaction.begin(error)) return false;
    const bool enabled = payload.getBool("enabled", false);
    const std::string preset = payload.getString("preset", "Custom");
    if (!library_->setSetting(eqKey("enabled"), enabled ? "1" : "0") ||
        !library_->setSetting(eqKey("preset"), preset) ||
        !library_->setSetting(eqKey("gains"), gains)) {
      if (error != nullptr) *error = "eq save failed";
      transaction.rollback();
      return false;
    }
    return transaction.commit(error);
  };

  dispatcher_.add("getEqState", [eqState](const Json&) { return eqState(); });

  dispatcher_.add("setEq", [this, saveEq, eqState](const Json& args) {
    const Json payload = requireObjectArg(args, 0, "setEq");
    const Json& gains = payload["gains"];
    // S17: exactly ten finite gains within +/-24 dB.
    if (!gains.isArray() || gains.size() != 10) {
      throw bridge::BadArgs("gains must be 10 numbers");
    }
    for (size_t i = 0; i < gains.size(); ++i) {
      const double value = gains.at(i).asDouble(std::nan(""));
      if (!std::isfinite(value) || value < -24.0 || value > 24.0) {
        throw bridge::BadArgs("gain out of range");
      }
    }
    std::string error;
    if (!saveEq(payload, &error)) throw bridge::Reject(error);
    emit("eq", eqState());  // renderer sync channel (_pushEq)
    return Json::boolean(true);
  });

  // ── plugin filesystem (PluginFS.swift:46-104) ───────────────────────────
  const std::string pluginRoot = pluginDir_;
  dispatcher_.add("listPlugins", [pluginRoot](const Json&) {
    Json out = Json::array();
    std::error_code ec;
    if (pluginRoot.empty()) return out;
    for (const auto& entry : std::filesystem::directory_iterator(pluginRoot, ec)) {
      if (ec) break;
      const std::string name = entry.path().filename().string();
      if (name.empty() || name.front() == '.') continue;
      if (!entry.is_directory(ec) || ec) continue;
      const std::filesystem::path root = entry.path();
      const std::filesystem::path manifest = root / "manifest.json";
      std::error_code sizeError;
      const auto size = std::filesystem::file_size(manifest, sizeError);
      Json item = Json::object();
      item.set("id", Json::string(name));
      if (sizeError || size > 64 * 1024) {
        item.set("error", Json::string(sizeError ? "manifest.json missing"
                                                 : "manifest.json too large"));
        out.push(std::move(item));
        continue;
      }
      std::ifstream file(manifest, std::ios::binary);
      std::string raw((std::istreambuf_iterator<char>(file)),
                      std::istreambuf_iterator<char>());
      std::string parseError;
      const Json parsed = Json::parse(raw, &parseError);
      if (!parseError.empty() || !parsed.isObject()) {
        item.set("error", Json::string("manifest.json invalid"));
        out.push(std::move(item));
        continue;
      }
      item.set("manifestRaw", parsed);
      out.push(std::move(item));
    }
    return out;
  });

  dispatcher_.add("readPluginFile", [pluginRoot](const Json& args) {
    const std::string pluginId = argString(args, 0);
    const std::string relPath = argString(args, 1);
    if (pluginRoot.empty() || pluginId.empty() || relPath.empty()) return Json();
    if (pluginId.find('/') != std::string::npos || pluginId.find('\\') != std::string::npos ||
        pluginId == "." || pluginId == "..") {
      return Json();
    }
    // std::filesystem joins keep the Windows separator correct; the string
    // comparisons below stay lexical on purpose (both sides are canonical).
    const std::filesystem::path root = std::filesystem::path(pluginRoot) / pluginId;
    const std::filesystem::path candidate = root / relPath;
    const std::string resolved = platform::canonicalize(candidate.string());
    const std::string rootResolved = platform::canonicalize(root.string());
    const char separator = platform::separator();
    if (rootResolved.empty() ||
        (resolved.rfind(rootResolved + separator, 0) != 0 && resolved != rootResolved)) {
      return Json();
    }
    std::error_code ec;
    if (!std::filesystem::is_regular_file(resolved, ec) || ec) return Json();
    const std::string normalizedRel = paths::normalize(relPath, paths::Style::Posix);
    const std::uintmax_t limit =
        normalizedRel == "manifest.json" ? 64 * 1024 : 2 * 1024 * 1024;
    const auto size = std::filesystem::file_size(resolved, ec);
    if (ec || size > limit) return Json();
    std::ifstream file(resolved, std::ios::binary);
    std::string text((std::istreambuf_iterator<char>(file)),
                     std::istreambuf_iterator<char>());
    return Json::string(std::move(text));
  });

  dispatcher_.add("uninstallPlugin", [pluginRoot](const Json& args) {
    const std::string pluginId = argString(args, 0);
    if (pluginRoot.empty() || pluginId.empty()) return Json::boolean(false);
    if (pluginId.find('/') != std::string::npos || pluginId.find('\\') != std::string::npos ||
        pluginId == "." || pluginId == "..") {
      return Json::boolean(false);
    }
    std::error_code ec;
    std::filesystem::remove_all(std::filesystem::path(pluginRoot) / pluginId, ec);
    return Json::boolean(!ec);
  });

  // Native-only helper for the host's reset dialog: wipes library data and
  // reports success (the confirmation itself stays a host concern).
  dispatcher_.add("resetDatabaseData", [this](const Json&) {
    return Json::boolean(library_->resetLibraryData());
  });

  // ── diagnostics (formerly DebugLog.swift bridge methods) ────────────────
  dispatcher_.add("setDiagnosticsEnabled", [this](const Json& args) {
    const bool enabled = bridge::argBool(args, 0, false);
    if (library_) library_->setSetting("diagnostics_enabled", enabled ? "1" : "0");
    diagnosticLog(std::string("DIAGNOSTICS enabled=") + (enabled ? "true" : "false"));
    return Json::boolean(true);
  });

  dispatcher_.add("getDiagnosticsPath", [this](const Json&) {
    return Json::string(diagnosticsPath());
  });

  dispatcher_.add("clearDiagnostics", [this](const Json&) {
    const std::string path = diagnosticsPath();
    if (!path.empty()) {
      std::error_code ec;
      std::filesystem::remove(path, ec);
    }
    return Json::boolean(true);
  });

  dispatcher_.add("logDiagnostic", [this](const Json& args) {
    const Json payload = args.at(0).isObject() ? args.at(0) : Json::object();
    diagnosticLog("PLUGIN id=" + payload.getString("pluginId", "unknown") + " level=" +
                  payload.getString("level", "info") + " message=" +
                  payload.getString("message"));
    return Json::boolean(true);
  });

  log::line("core", "registered " + std::to_string(dispatcher_.methods().size()) +
                        " bridge methods");
}

}  // namespace fp
