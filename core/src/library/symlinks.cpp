// FreePlayer core — imported_symlinks trust records (config DB).
//
// Port of Database.swift:583-594. The import pipeline records the resolved
// target of every symlink it creates so the path policy can trust a link whose
// target legitimately lives outside the library — but only while the on-disk
// target still matches (Paths.swift:84-92). Keeping the table in the config DB
// means the records stay machine-local and a library reset clears them.

#include <string>

#include "fp/library.hpp"

namespace fp {

bool Library::recordSymlink(const std::string& libPath, const std::string& target) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // INSERT OR REPLACE matches SQLite's upsert for a PRIMARY KEY conflict and is
  // what Database.recordSymlink used.
  return runSql(
      config_,
      "INSERT OR REPLACE INTO imported_symlinks (lib_path, target) VALUES (?, ?)",
      {Json::string(libPath), Json::string(target)});
}

Json Library::symlinkTarget(const std::string& libPath) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const Json rows = queryAll(
      config_, "SELECT target FROM imported_symlinks WHERE lib_path = ?",
      {Json::string(libPath)});
  if (!rows.isArray() || rows.size() == 0) return Json();
  return rows.at(0)["target"];
}

Json Library::allSymlinks() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Deterministic order: the backfill walks every track anyway, but a stable
  // list keeps tests and diagnostics reproducible.
  return queryAll(config_,
                  "SELECT lib_path, target FROM imported_symlinks ORDER BY lib_path",
                  {});
}

}  // namespace fp
