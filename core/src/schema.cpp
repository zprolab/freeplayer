#include "fp/schema.hpp"

namespace fp {
namespace schema {

namespace {

bool applySql(Db& db, const char* sql, const char* kind, std::string* error) {
  const int current = userVersion(db);
  if (current < 0) {
    if (error != nullptr) *error = std::string(kind) + ": cannot read PRAGMA user_version";
    return false;
  }
  if (current > kVersion) {
    if (error != nullptr) {
      *error = std::string(kind) + ": database schema v" + std::to_string(current) +
               " is newer than this build (v" + std::to_string(kVersion) +
               "); refusing to write";
    }
    return false;
  }
  Db::Transaction tx(db);
  if (!tx.begin(error)) return false;
  if (!db.exec(sql, error)) return false;
  if (!setUserVersion(db, kVersion, error)) return false;
  return tx.commit(error);
}

}  // namespace

bool applyConfig(Db& db, std::string* error) {
  return applySql(db, kConfigSql, "config", error);
}

bool applyTracks(Db& db, std::string* error) {
  return applySql(db, kTracksSql, "tracks", error);
}

int userVersion(Db& db) {
  std::string error;
  auto stmt = db.prepare("PRAGMA user_version;", &error);
  if (!stmt) return -1;
  if (!stmt->step(&error)) return -1;
  return static_cast<int>(stmt->columnInt64(0));
}

bool setUserVersion(Db& db, int version, std::string* error) {
  return db.exec("PRAGMA user_version=" + std::to_string(version) + ";", error);
}

}  // namespace schema
}  // namespace fp
