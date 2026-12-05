// FreePlayer core — schema identity and migration application.
//
// The DDL lives in core/schema/*.sql and is compiled into string constants
// (see CMakeLists.txt). Schema version is tracked with PRAGMA user_version so
// a tracks.db that travelled from another OS (D6: shared library) can be
// recognised, migrated or refused instead of silently written by an older
// build.
#pragma once

#include <string>

#include "fp/db.hpp"

namespace fp {
namespace schema {

/// Bumped whenever a migration is added. The value is stored in user_version.
/// Version 2 (D6 shared library): tracks.db path columns (file_path,
/// cover_path, lrc_path) are stored relative to the library root so the library
/// directory can move between operating systems. Library::openTracksLocked()
/// migrates a v1 database in place before stamping this version; a database
/// written by a newer build is still refused.
constexpr int kVersion = 2;

extern const char* const kConfigSql;
extern const char* const kTracksSql;

/// Create the config schema (settings, imported_symlinks) and stamp
/// user_version when the file is empty. Idempotent.
bool applyConfig(Db& db, std::string* error);
/// Create the tracks schema and stamp user_version. Idempotent.
bool applyTracks(Db& db, std::string* error);

/// Version recorded in the database, or -1 on error.
int userVersion(Db& db);
bool setUserVersion(Db& db, int version, std::string* error);

}  // namespace schema
}  // namespace fp
