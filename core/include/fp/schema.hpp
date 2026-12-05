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
/// reconciles the columns and migrates the paths of any database below this
/// version before applyTracks() stamps it (released 1.x databases still carry
/// user_version 0), and repairs a database the broken v2-alpha build already
/// stamped 2; a database written by a newer build is still refused.
constexpr int kVersion = 2;

extern const char* const kConfigSql;
extern const char* const kTracksSql;

/// Create the config schema (settings, imported_symlinks) and stamp
/// user_version when the file is empty. Idempotent.
bool applyConfig(Db& db, std::string* error);
/// Ensure the tracks DDL and stamp user_version. Idempotent. CREATE IF NOT
/// EXISTS cannot add columns to an existing table: an upgrade path must call
/// reconcileTracks() (and migrate the stored paths) BEFORE this stamps the
/// version, which is what Library does.
bool applyTracks(Db& db, std::string* error);

/// Bring an EXISTING tracks database's column set up to the current DDL by
/// adding any column the DDL declares but a table lacks. The expected set is
/// parsed from kTracksSql itself, so this cannot drift from the schema; missing
/// tables are left for applyTracks() (CREATE TABLE IF NOT EXISTS), which also
/// (re-)creates the indexes after the columns exist. Idempotent: a current
/// database performs no writes. `columnsAdded` receives the number of columns
/// added. This exists because released 1.x databases never wrote user_version
/// and gained columns over releases; CREATE IF NOT EXISTS alone can never add
/// one, so an upgraded library would otherwise be stamped current while
/// missing `loudness_*`/`lrc_path`/provenance columns.
bool reconcileTracks(Db& db, int* columnsAdded = nullptr,
                     std::string* error = nullptr);

/// Version recorded in the database, or -1 on error.
int userVersion(Db& db);
bool setUserVersion(Db& db, int version, std::string* error);

}  // namespace schema
}  // namespace fp
