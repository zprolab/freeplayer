// FreePlayer core — settings (config DB).
//
// Port of Database.swift:569-581. The settings table is `(key TEXT PRIMARY KEY,
// value TEXT NOT NULL)`, so a key can never store SQL NULL; deleting the row is
// how the Swift `setSetting(key, nil)` removed a preference.

#include <string>
#include <vector>

#include "fp/library.hpp"

namespace fp {

Json Library::getSetting(const std::string& key) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const Json rows =
      queryAll(config_, "SELECT value FROM settings WHERE key = ?", {Json::string(key)});
  if (!rows.isArray() || rows.size() == 0) return Json();
  // The column is NOT NULL, but a foreign/legacy writer could still leave a
  // NULL; the Swift code treated that as "missing" too.
  return rows.at(0)["value"];
}

bool Library::setSetting(const std::string& key, const std::string& value) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // INSERT OR REPLACE is the exact upsert Database.swift:580 used.
  return runSql(config_,
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                {Json::string(key), Json::string(value)});
}

bool Library::setSetting(const std::string& key, const Json& value) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (value.isNull()) return deleteSetting(key);
  // The bridge stringifies scalar preference values before calling the DB
  // layer; do the same for direct C++ callers so the TEXT column never gets a
  // binary/blob value.
  if (value.isString()) return setSetting(key, value.asString());
  return setSetting(key, value.dump());
}

bool Library::deleteSetting(const std::string& key) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return runSql(config_, "DELETE FROM settings WHERE key = ?", {Json::string(key)});
}

}  // namespace fp
