// FreePlayer core — library layer: shared SQL plumbing + lifecycle.
//
// Every helper here assumes the caller already holds mutex_ (the recursive
// lock). Domain files (settings/tracks/playlists/history/loudness/symlinks)
// only contain their SQL; this file owns the connection state and the two
// one-shot maintenance passes the Swift shell ran on startup/switch
// (Database.swift:357-522).

#include "fp/library.hpp"

#include <algorithm>
#include <cmath>
#include <filesystem>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "fp/log.hpp"
#include "fp/paths.hpp"
#include "fp/platform.hpp"
#include "fp/schema.hpp"

namespace fp {
namespace {

/// Database keys the Swift shell used for one-shot maintenance markers. They
/// live in the config DB, not the tracks DB, so a library reset cannot erase
/// the "already migrated" fact (Database.swift:370, 495).
constexpr const char* kSplitMigrationDoneKey = "db.split_migration_done";
constexpr const char* kPlayHistoryClampedKey = "db.play_history_duration_clamped";

/// `<dir>/<leaf>`, tolerating a trailing separator on `dir` (the Swift code
/// used NSString.appendingPathComponent).
std::string joinPath(const std::string& dir, const std::string& leaf) {
  if (dir.empty()) return leaf;
  const char last = dir.back();
  if (last == '/' || last == '\\') return dir + leaf;
  return dir + platform::separator() + leaf;
}

/// sqlite3 creates a database file but not its parent directory
/// (Database.swift:199-201); a first launch has to create it.
void ensureParentDirectory(const std::string& path) {
  std::error_code error;
  const std::filesystem::path file(path);
  if (file.has_parent_path() && !file.parent_path().empty()) {
    std::filesystem::create_directories(file.parent_path(), error);
  }
}

/// True when a settings value is the Swift-style marker string "1".
bool markerIsSet(const Json& value) {
  return value.isString() && value.asString() == "1";
}

/// Column names of `PRAGMA <pragma>` (index 1 of table_info rows).
std::vector<std::string> pragmaColumns(Db& db, const std::string& pragma) {
  std::vector<std::string> names;
  std::string error;
  auto stmt = db.prepare(pragma, &error);
  if (!stmt) return names;
  while (stmt->step(&error)) names.push_back(stmt->columnText(1));
  return names;
}

/// True when the tracks table exists AND has at least one row. The path
/// migration passes are pointless (and would create the file's first table)
/// on a brand-new or empty library; a missing table makes prepare() fail,
/// which reads as "no rows".
bool tracksTableHasRows(Db& db) {
  std::string error;
  auto stmt = db.prepare("SELECT COUNT(*) AS c FROM tracks", &error);
  if (!stmt) return false;
  if (!stmt->step(&error)) return false;
  return stmt->columnInt64(0) > 0;
}

/// Column names present in BOTH `main.<table>` and the attached `legacy.<table>`,
/// in destination order (Database.swift:524-542). The copy must never depend on
/// the two schemas being column-for-column identical: an older library file has
/// fewer columns and a bare `SELECT *` would make the INSERT fail silently.
///
/// `table` is always one of the fixed literals in the migration table list, so
/// interpolating it into the PRAGMA is not an injection sink.
std::vector<std::string> sharedTableColumns(Db& db, const std::string& table) {
  const std::vector<std::string> legacy =
      pragmaColumns(db, "PRAGMA legacy.table_info(" + table + ")");
  const std::set<std::string> legacySet(legacy.begin(), legacy.end());
  std::vector<std::string> shared;
  for (const std::string& name :
       pragmaColumns(db, "PRAGMA main.table_info(" + table + ")")) {
    if (legacySet.count(name) != 0) shared.push_back(name);
  }
  return shared;
}

std::string join(const std::vector<std::string>& parts, const char* separator) {
  std::string out;
  for (size_t i = 0; i < parts.size(); ++i) {
    if (i != 0) out += separator;
    out += parts[i];
  }
  return out;
}

/// Whitespace used by queryStats' search trim. The Swift
/// `trimmingCharacters(in: .whitespacesAndNewlines)` is Unicode-aware; the
/// renderer only sends typed search text, so ASCII whitespace is the useful
/// subset and keeps the helper allocation-free.
bool isSearchSpace(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
}

/// RAII DETACH: the attached database must not leak into the next maintenance
/// pass, and it has to be released even when the copy rolls back.
struct Detached {
  Db* db;
  ~Detached() {
    std::string ignored;
    db->exec("DETACH DATABASE legacy", &ignored);
  }
};

/// Restore `PRAGMA foreign_keys=ON` after the copy; the migration turns it off
/// so table order does not matter (Database.swift:430-431).
struct ForeignKeysRestored {
  Db* db;
  ~ForeignKeysRestored() {
    std::string ignored;
    db->exec("PRAGMA foreign_keys=ON", &ignored);
  }
};

// ── D6 stored-path helpers ──────────────────────────────────────────────────
// The rules themselves live in fp::paths (toStoredRelative/fromStoredRelative);
// these helpers only describe the host and locate the library root.

/// True when `value` is absolute under `style`. Migration has to recognise an
/// absolute value written by ANY supported OS, whatever the current host is, so
/// a v1 DB that travelled from macOS to Windows still converts instead of being
/// mistaken for a relative value.
bool isAbsoluteForStyle(const std::string& value, paths::Style style) {
  if (value.empty()) return false;
  if (style == paths::Style::Windows) {
    const bool drivePrefix = value.size() >= 2 && value[1] == ':' &&
                             ((value[0] >= 'A' && value[0] <= 'Z') ||
                              (value[0] >= 'a' && value[0] <= 'z'));
    return drivePrefix || value[0] == '\\' || value[0] == '/';
  }
  return value[0] == '/';
}

/// Path grammar derived from a path's shape (D6 design: "derive from the DB
/// path shape or expose it via the Library constructor/config"). The library
/// layer cannot ask the platform module here because that module is not part of
/// the isolated `FP_MODULE=library` build, so the native spelling is the
/// authority: a POSIX absolute path always starts with '/', while a Windows one
/// has a drive prefix ("C:\\...") or backslashes (UNC and regular paths). The
/// backslash test only applies to paths that are not POSIX-absolute, so a POSIX
/// directory whose name contains a backslash (legal, if bizarre) still resolves
/// to Posix first.
paths::Style pathStyleFromShape(const std::string& path) {
  if (path.empty()) return paths::Style::Posix;
  if (path[0] == '/') return paths::Style::Posix;  // POSIX root
  const bool drivePrefix = path.size() >= 2 && path[1] == ':';
  if (drivePrefix) return paths::Style::Windows;
  if (path.find('\\') != std::string::npos) return paths::Style::Windows;
  return paths::Style::Posix;
}

/// The tracks DB always lives at `<libraryRoot>/tracks.db`, so the library root
/// is the parent directory of the database path. The layout is derived from the
/// path TEXT rather than std::filesystem::path::string(), so the UTF-8 bytes the
/// host passed stay intact on every OS (a Windows narrow-string round trip can
/// go through the ANSI code page). Only a relative DB path falls back to
/// std::filesystem::absolute() to make it absolute first.
struct DbLayout {
  std::string root;  // absolute, normalised; empty when it cannot be derived
  paths::Style style = paths::Style::Posix;
};

DbLayout layoutFromTracksDbPath(const std::string& path) {
  DbLayout layout;
  layout.style = pathStyleFromShape(path);
  std::string absolute = path;
  if (!isAbsoluteForStyle(absolute, layout.style)) {
    std::error_code error;
    const std::filesystem::path resolved = std::filesystem::absolute(path, error);
    if (!error) absolute = resolved.string();
    layout.style = pathStyleFromShape(absolute);
  }
  const bool windows = layout.style == paths::Style::Windows;
  const std::size_t slash = absolute.find_last_of(windows ? "/\\" : "/");
  if (slash == std::string::npos) return layout;  // no parent component
  std::string parent = absolute.substr(0, slash);
  if (parent.empty()) {
    parent = "/";  // POSIX root
  } else if (windows && parent.size() == 2 && parent[1] == ':') {
    parent += "\\";  // drive root: "C:" -> "C:\\"
  }
  layout.root = paths::normalize(parent, layout.style);
  return layout;
}

}  // namespace

// ── lifetime ────────────────────────────────────────────────────────────────

Library::Library() = default;

Library::~Library() { closeAll(); }

// ── transaction ─────────────────────────────────────────────────────────────

Library::Transaction::Transaction(Library& library, Domain domain)
    : library_(library), domain_(domain), lock_(library.mutex_) {}

Library::Transaction::~Transaction() {
  // A scope that never reached commit() must not leak a write lock or a
  // half-applied change (Database.swift:994-1000).
  if (active_) rollback();
}

Db& Library::Transaction::connection() {
  return domain_ == Domain::Tracks ? library_.tracks_ : library_.config_;
}

bool Library::Transaction::begin(std::string* error) {
  if (active_) {
    if (error != nullptr) *error = "transaction already active";
    return false;
  }
  // IMMEDIATE takes the write lock up front, like the Swift Begin IMMEDIATE:
  // a deferred transaction that upgrades mid-way can fail with SQLITE_BUSY
  // while the host connection commits under WAL (Database.swift:987).
  if (!connection().exec("BEGIN IMMEDIATE;", error)) return false;
  active_ = true;
  return true;
}

bool Library::Transaction::commit(std::string* error) {
  if (!active_) {
    if (error != nullptr) *error = "transaction not active";
    return false;
  }
  if (!connection().exec("COMMIT;", error)) {
    std::string ignored;
    connection().exec("ROLLBACK;", &ignored);
    active_ = false;
    return false;
  }
  active_ = false;
  return true;
}

void Library::Transaction::rollback() {
  if (!active_) return;
  std::string ignored;
  connection().exec("ROLLBACK;", &ignored);
  active_ = false;
}

// ── lifecycle ───────────────────────────────────────────────────────────────

bool Library::openConfig(const std::string& path, std::string* error) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return openConfigLocked(path, error);
}

bool Library::openConfigLocked(const std::string& path, std::string* error) {
  if (path.empty()) {
    if (error != nullptr) *error = "config database path is empty";
    return false;
  }
  ensureParentDirectory(path);
  // Db::open already applies the four pragmas (WAL/synchronous/busy_timeout/
  // foreign_keys) that Database.open/_.openTracksDb used.
  if (!config_.open(path, error)) return false;
  if (!schema::applyConfig(config_, error)) {
    config_.close();
    return false;
  }
  return true;
}

bool Library::openTracks(const std::string& path, std::string* error) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return openTracksLocked(path, error);
}

bool Library::openTracksLocked(const std::string& path, std::string* error) {
  if (path.empty()) {
    if (error != nullptr) *error = "tracks database path is empty";
    return false;
  }
  // D6: the tracks DB always lives at <libraryRoot>/tracks.db, so the root is
  // the parent of this file. Derive it (and the host grammar) once per open;
  // switchTracks() goes through here too, so switching libraries re-derives it.
  const DbLayout layout = layoutFromTracksDbPath(path);
  const paths::Style style = layout.style;
  const std::string& root = layout.root;
  libraryRoot_.clear();
  pathStyle_ = style;
  ensureParentDirectory(path);
  if (!tracks_.open(path, error)) return false;

  // The upgrade path must not rely on a version stamp the released 1.x shell
  // never wrote (it always left PRAGMA user_version at 0) and must repair a
  // database the v2-alpha build already stamped 2 without migrating anything.
  // Order matters:
  //   1. read the version (also refuses a newer build's database below);
  //   2. reconcile columns from the shipped DDL (ALL versions: 1.x gained
  //      columns over releases and CREATE IF NOT EXISTS can never add one);
  //   3. migrate paths for every pre-v2 version, and repair the absolute rows
  //      the broken v2-alpha build left behind under a v2 stamp;
  //   4. only then run schema::applyTracks(), which is what writes kVersion.
  // A failure at any step closes the connection instead of silently leaving a
  // half-migrated library that reads as empty.
  const int version = schema::userVersion(tracks_);
  if (version < 0) {
    if (error != nullptr) *error = "tracks database: cannot read PRAGMA user_version";
    tracks_.close();
    return false;
  }
  if (version > schema::kVersion) {
    // Let applyTracks() produce its standard "newer than this build" refusal
    // without reconciling or writing anything first.
    schema::applyTracks(tracks_, error);
    tracks_.close();
    return false;
  }
  if (!schema::reconcileTracks(tracks_, nullptr, error)) {
    tracks_.close();
    return false;
  }
  if (tracksTableHasRows(tracks_)) {
    if (version < schema::kVersion) {
      // Pre-D6 (including a released 1.x DB with user_version 0): absolute
      // rows are rebased onto the current library root.
      if (!migrateStoredPathsLocked(root, style, error)) {
        tracks_.close();
        return false;
      }
    } else if (!repairStoredPathsLocked(root, style, error)) {
      // Already stamped v2, but the previous build may have stamped it
      // without migrating: repair any under-root absolute rows. Relative,
      // out-of-root and tampered values are left alone.
      tracks_.close();
      return false;
    }
  }
  // Stamps kVersion (and creates the indexes, which could not be created while
  // a referenced column was still missing).
  if (!schema::applyTracks(tracks_, error)) {
    tracks_.close();
    return false;
  }
  libraryRoot_ = root;
  pathStyle_ = style;
  return true;
}

bool Library::switchTracks(const std::string& libraryDir, std::string* error) {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (libraryDir.empty()) {
    if (error != nullptr) *error = "library directory is empty";
    return false;
  }
  const std::string path = joinPath(libraryDir, "tracks.db");
  // Repointing at the same file must not churn the connection: a background
  // import could be mid-statement (Database.swift:343).
  if (tracks_.isOpen() && tracks_.path() == path) return true;
  tracks_.close();
  if (!openTracksLocked(path, error)) return false;
  // switchTracksDb always ran the legacy migration (which itself finishes with
  // the play-history clamp). Failures are logged rather than fatal: the app
  // still works against the freshly opened database.
  if (!migrateLegacyTracks()) {
    log::line("db", "legacy split-database migration failed");
  }
  return true;
}

void Library::closeAll() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  // Db::close retries on SQLITE_BUSY internally (the Swift 50 x 100ms loop).
  tracks_.close();
  config_.close();
}

bool Library::configOpen() const {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return config_.isOpen();
}

bool Library::tracksOpen() const {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return tracks_.isOpen();
}

std::string Library::configPath() const {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return config_.path();
}

std::string Library::tracksPath() const {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  return tracks_.path();
}

// ── SQL plumbing ────────────────────────────────────────────────────────────

Json Library::queryAll(Db& db, const std::string& sql,
                       const std::vector<Json>& params, std::string* error) {
  Json rows = Json::array();
  if (!db.isOpen()) return rows;
  std::string localError;
  auto stmt = db.prepare(sql, &localError);
  if (!stmt) {
    if (error != nullptr) *error = localError;
    return rows;
  }
  for (size_t i = 0; i < params.size(); ++i) {
    stmt->bindJson(static_cast<int>(i) + 1, params[i]);
  }
  for (;;) {
    std::string stepError;
    const bool hasRow = stmt->step(&stepError);
    if (!hasRow) {
      if (!stepError.empty() && error != nullptr) *error = stepError;
      break;
    }
    rows.push(stmt->rowJson());
  }
  return rows;
}

Json Library::queryOne(Db& db, const std::string& sql,
                       const std::vector<Json>& params) {
  return firstRow(queryAll(db, sql, params));
}

int64_t Library::queryInt(Db& db, const std::string& sql,
                          const std::vector<Json>& params, int64_t fallback) {
  if (!db.isOpen()) return fallback;
  std::string error;
  auto stmt = db.prepare(sql, &error);
  if (!stmt) return fallback;
  for (size_t i = 0; i < params.size(); ++i) {
    stmt->bindJson(static_cast<int>(i) + 1, params[i]);
  }
  std::string stepError;
  if (!stmt->step(&stepError)) return fallback;
  return stmt->columnInt64(0);
}

double Library::queryDouble(Db& db, const std::string& sql,
                            const std::vector<Json>& params, double fallback) {
  if (!db.isOpen()) return fallback;
  std::string error;
  auto stmt = db.prepare(sql, &error);
  if (!stmt) return fallback;
  for (size_t i = 0; i < params.size(); ++i) {
    stmt->bindJson(static_cast<int>(i) + 1, params[i]);
  }
  std::string stepError;
  if (!stmt->step(&stepError)) return fallback;
  return stmt->columnDouble(0);
}

bool Library::runSql(Db& db, const std::string& sql,
                     const std::vector<Json>& params, std::string* error) {
  if (!db.isOpen()) {
    if (error != nullptr) *error = "database not open";
    return false;
  }
  std::string localError;
  auto stmt = db.prepare(sql, &localError);
  if (!stmt) {
    if (error != nullptr) *error = localError;
    return false;
  }
  for (size_t i = 0; i < params.size(); ++i) {
    stmt->bindJson(static_cast<int>(i) + 1, params[i]);
  }
  return stmt->run(error);
}

int64_t Library::runInsert(Db& db, const std::string& sql,
                           const std::vector<Json>& params, std::string* error) {
  if (!runSql(db, sql, params, error)) return 0;
  return db.lastInsertRowid();
}

Json Library::firstRow(const Json& rows) {
  if (!rows.isArray() || rows.size() == 0) return Json();
  return rows.at(0);
}

Json Library::makePage(const Json& rows, int64_t total, int64_t limit,
                       int64_t offset) {
  Json page = Json::object();
  page.set("rows", rows);
  page.set("total", Json::integer(total));
  page.set("limit", Json::integer(limit));
  page.set("offset", Json::integer(offset));
  return page;
}

Json Library::fieldOr(const Json& row, const char* key, const Json& fallback) {
  // Swift's `dict[key] ?? default` does not take the default for an explicit
  // NSNull, and callers rely on that: a NULL artist stays NULL instead of
  // silently becoming 'Unknown Artist'.
  return row.has(key) ? row[key] : fallback;
}

std::string Library::likePattern(const std::string& raw) {
  std::string escaped;
  escaped.reserve(raw.size() + 2);
  for (const char c : raw) {
    if (c == '\\' || c == '%' || c == '_') escaped.push_back('\\');
    escaped.push_back(c);
  }
  return "%" + escaped + "%";
}

std::string Library::trimSearch(const std::string& raw) {
  size_t begin = 0;
  size_t end = raw.size();
  while (begin < end && isSearchSpace(raw[begin])) ++begin;
  while (end > begin && isSearchSpace(raw[end - 1])) --end;
  return raw.substr(begin, end - begin);
}

std::string Library::truncateSearch(const std::string& raw, size_t maxCodepoints) {
  size_t codepoints = 0;
  size_t index = 0;
  while (index < raw.size() && codepoints < maxCodepoints) {
    // UTF-8 continuation bytes are 10xxxxxx; every other byte starts a code
    // point. Cutting only on a lead byte never splits a sequence.
    if ((static_cast<unsigned char>(raw[index]) & 0xC0) != 0x80) ++codepoints;
    ++index;
  }
  return raw.substr(0, index);
}

// ── D6 stored-path translation (the Library boundary) ───────────────────────
// Raw tracks.db rows are relative; every public method speaks absolute paths.
// These helpers are the only place the two forms meet (fp::paths owns the rules
// and the escaping/containment checks).

Json Library::storedFilePath(const Json& absolute) const {
  // An explicit JSON null stays null so the NOT NULL constraint still rejects a
  // caller that forgot file_path (the pre-D6 behaviour).
  if (!absolute.isString()) return absolute;
  const std::string stored =
      paths::toStoredRelative(libraryRoot_, absolute.asString(), pathStyle_);
  if (stored.empty() && !absolute.asString().empty()) {
    log::line("db", "track file_path is outside the library, storing it as missing: " +
                        absolute.asString());
  }
  return Json::string(stored);
}

Json Library::storedOptionalPath(const Json& absolute) const {
  if (absolute.isNull()) return Json();
  if (!absolute.isString()) return absolute;
  if (absolute.asString().empty()) return Json();
  const std::string stored =
      paths::toStoredRelative(libraryRoot_, absolute.asString(), pathStyle_);
  if (stored.empty()) {
    log::line("db", "track media path is outside the library, clearing it: " +
                        absolute.asString());
    return Json();
  }
  return Json::string(stored);
}

Json Library::absoluteFilePath(const Json& stored) const {
  if (!stored.isString() || stored.asString().empty()) return Json::string("");
  const std::string absolute =
      paths::fromStoredRelative(libraryRoot_, stored.asString(), pathStyle_);
  // fromStoredRelative("") maps to the root, but an empty stored value was
  // handled above; a value that normalises to the root itself is not a file.
  if (absolute.empty() || absolute == libraryRoot_) return Json::string("");
  return Json::string(absolute);
}

Json Library::absoluteOptionalPath(const Json& stored) const {
  if (!stored.isString() || stored.asString().empty()) return Json();
  const std::string absolute =
      paths::fromStoredRelative(libraryRoot_, stored.asString(), pathStyle_);
  if (absolute.empty() || absolute == libraryRoot_) return Json();
  return Json::string(absolute);
}

void Library::absolutizeTrackRow(Json& row) const {
  if (!row.isObject()) return;
  // getPlayHistory()/pendingLoudness() select a subset of these columns, so
  // convert whatever the row actually carries.
  if (row.has("file_path")) row.set("file_path", absoluteFilePath(row["file_path"]));
  if (row.has("cover_path")) {
    row.set("cover_path", absoluteOptionalPath(row["cover_path"]));
  }
  if (row.has("lrc_path")) {
    row.set("lrc_path", absoluteOptionalPath(row["lrc_path"]));
  }
}

Json Library::absolutizeTrackRows(const Json& rows) const {
  if (!rows.isArray()) return rows;
  // Json exposes its array elements read-only, so build a fresh array instead
  // of mutating in place.
  Json converted = Json::array();
  for (const Json& row : rows.elements()) {
    Json copy = row;
    absolutizeTrackRow(copy);
    converted.push(std::move(copy));
  }
  return converted;
}

// ── D6 stored-path migration ───────────────────────────────────────────────

bool Library::convertTrackPathsLocked(const std::string& root,
                                      paths::Style style,
                                      PathConversionMode mode,
                                      std::string* error) {
  if (!tracks_.isOpen()) {
    if (error != nullptr) *error = "tracks database not open";
    return false;
  }
  const std::string normalizedRoot = paths::normalize(root, style);
  if (normalizedRoot.empty()) {
    if (error != nullptr) *error = "library root is unknown";
    return false;
  }
  // v2 repair mode only converts absolute values under the current root; it
  // must leave relative, out-of-root and tampered values byte-identical.
  const bool repairOnly = mode == PathConversionMode::RepairV2;

  std::string localError;
  auto update = tracks_.prepare(
      "UPDATE tracks SET file_path = ?, cover_path = ?, lrc_path = ? WHERE id = ?",
      &localError);
  if (!update) {
    if (error != nullptr) *error = localError;
    return false;
  }

  int64_t rewritten = 0;
  int64_t missing = 0;
  int64_t conflicts = 0;

  // Keyset-paginate by id instead of loading the whole table: a 100k-track
  // library would otherwise sit in memory as JSON for the duration of the pass.
  // Each batch's SELECT is finalized before its UPDATEs run, so SQLite never
  // reads and writes the same table through one statement, and the whole pass
  // stays inside the caller's transaction.
  //
  // v2 repair only ever touches absolute spellings, so it filters the scan to
  // rows that look absolute (POSIX '/', Windows drive 'X:', UNC '\'). On a
  // healthy v2 library the pass therefore returns no rows and writes nothing,
  // which keeps the repair cheap enough to run on every open.
  std::string selectSql =
      "SELECT id, file_path, cover_path, lrc_path FROM tracks WHERE id > ?";
  if (repairOnly) {
    const auto absolutePredicate = [](const char* column) {
      const std::string c(column);
      // char(92) is a single backslash (a SQL string does not process C
      // escapes); a drive prefix is a letter followed by ':'.
      return "(" + c + " IS NOT NULL AND (substr(" + c + ",1,1) = '/' OR substr(" +
             c + ",1,1) = char(92) OR (length(" + c + ") > 2 AND substr(" +
             c + ",2,1) = ':')))";
    };
    selectSql += " AND (" + absolutePredicate("file_path") + " OR " +
                 absolutePredicate("cover_path") + " OR " +
                 absolutePredicate("lrc_path") + ")";
  }
  selectSql += " ORDER BY id LIMIT ?";
  constexpr int64_t kBatchRows = 512;
  int64_t lastId = 0;
  bool exhausted = false;
  while (!exhausted) {
    const Json rows = queryAll(
        tracks_, selectSql,
        {Json::integer(lastId), Json::integer(kBatchRows)});
    if (!rows.isArray() || rows.size() == 0) break;
    if (static_cast<int64_t>(rows.size()) < kBatchRows) exhausted = true;
    for (const Json& row : rows.elements()) {
      if (!row.isObject()) continue;
      const int64_t id = row.getInt64("id", 0);
      if (id <= 0) continue;
      lastId = id;
      // file_path is NOT NULL; a foreign writer that produced something else is
      // left alone rather than risk a constraint failure mid-migration.
      if (!row["file_path"].isString()) continue;
      const std::string storedFile = row["file_path"].asString();

      // ── file_path: absolute -> relative (legacy: outside/tampered -> "").
      std::string nextFile = storedFile;
      if (repairOnly) {
        // Already stamped v2 by the broken build: only an absolute value that
        // resolves under the CURRENT library is ours to convert. Everything
        // else stays exactly as found (a v2 file is not reinterpreted).
        if (!storedFile.empty() && isAbsoluteForStyle(storedFile, style)) {
          const std::string converted =
              paths::toStoredRelative(normalizedRoot, storedFile, style);
          if (!converted.empty()) nextFile = converted;
        }
      } else if (!storedFile.empty()) {
        if (isAbsoluteForStyle(storedFile, style)) {
          nextFile = paths::toStoredRelative(normalizedRoot, storedFile, style);
          if (nextFile.empty()) {
            // Legacy absolute path outside the current library root: the D6
            // decision is to mark it missing instead of inventing a mapping.
            ++missing;
            log::line("db", "tracks.db migration: file_path outside the library (id " +
                                std::to_string(id) + "): " + storedFile);
          }
        } else if (paths::fromStoredRelative(normalizedRoot, storedFile, style)
                       .empty()) {
          // Already relative but escaping or absolute-in-stored-form: missing.
          ++missing;
          log::line("db", "tracks.db migration: rejected relative file_path (id " +
                              std::to_string(id) + "): " + storedFile);
          nextFile.clear();
        }
      }
      // file_path is UNIQUE NOT NULL, so multiple out-of-root legacy rows all
      // becoming "" would collide. Keep the legacy absolute value for the later
      // rows (reads reject absolute stored values, so they still read missing)
      // instead of failing or deleting user rows.
      if (nextFile != storedFile) {
        const int64_t clash = queryInt(
            tracks_, "SELECT COUNT(*) AS c FROM tracks WHERE file_path = ? AND id <> ?",
            {Json::string(nextFile), Json::integer(id)}, 0);
        if (clash > 0) {
          ++conflicts;
          log::line("db", "tracks.db migration: file_path conflict for id " +
                              std::to_string(id) + ", keeping the legacy value: " +
                              storedFile);
          nextFile = storedFile;
        }
      }

      // ── cover_path / lrc_path: nullable, so null is the missing form.
      bool coverChanged = false;
      bool lrcChanged = false;
      // Empty strings are normalised to NULL (the schema's one missing value);
      // a value that does not resolve inside the library becomes NULL too.
      const auto convertNullable = [&](const Json& value, const char* column,
                                       bool* changed) -> Json {
        if (!value.isString()) return value;  // NULL (or a foreign type) stays
        const std::string stored = value.asString();
        if (repairOnly) {
          // v2 repair: leave empty/relative/foreign spellings alone; only an
          // absolute value that resolves under this library becomes relative.
          if (stored.empty() || !isAbsoluteForStyle(stored, style)) return value;
          const std::string converted =
              paths::toStoredRelative(normalizedRoot, stored, style);
          if (converted.empty()) return value;  // outside the root: untouched
          *changed = true;
          return Json::string(converted);
        }
        if (stored.empty()) {
          *changed = true;
          return Json();
        }
        std::string next;
        if (isAbsoluteForStyle(stored, style)) {
          next = paths::toStoredRelative(normalizedRoot, stored, style);
          if (next.empty()) {
            ++missing;
            log::line("db", std::string("tracks.db migration: ") + column +
                                " outside the library (id " + std::to_string(id) +
                                "): " + stored);
            *changed = true;
            return Json();
          }
        } else {
          if (paths::fromStoredRelative(normalizedRoot, stored, style).empty()) {
            ++missing;
            log::line("db", std::string("tracks.db migration: rejected relative ") +
                                column + " (id " + std::to_string(id) + "): " + stored);
            *changed = true;
            return Json();
          }
          return value;  // already a valid stored relative path: unchanged
        }
        *changed = (next != stored);
        return Json::string(next);
      };
      const Json nextCover = convertNullable(row["cover_path"], "cover_path", &coverChanged);
      const Json nextLrc = convertNullable(row["lrc_path"], "lrc_path", &lrcChanged);

      if (nextFile == storedFile && !coverChanged && !lrcChanged) continue;
      update->bind(1, nextFile);
      update->bindJson(2, nextCover);
      update->bindJson(3, nextLrc);
      update->bind(4, id);
      if (!update->run(&localError)) {
        if (error != nullptr) {
          *error = "tracks path migration failed for id " + std::to_string(id) + ": " +
                   localError;
        }
        return false;
      }
      update->reset();
      ++rewritten;
    }
  }

  if (repairOnly) {
    // A healthy v2 library finds nothing to repair; stay quiet for it.
    if (rewritten != 0 || conflicts != 0) {
      log::line("db", "tracks.db v2 repair: " + std::to_string(rewritten) +
                          " absolute path row(s) converted to library-relative (" +
                          std::to_string(conflicts) + " conflict(s) left untouched)");
    }
  } else {
    log::line("db", "tracks.db migration: " + std::to_string(rewritten) +
                        " rows rewritten, " + std::to_string(missing) +
                        " missing paths, " + std::to_string(conflicts) +
                        " path conflicts");
  }
  return true;
}

bool Library::migrateStoredPathsLocked(const std::string& root,
                                       paths::Style style,
                                       std::string* error) {
  if (!tracks_.isOpen()) {
    if (error != nullptr) *error = "tracks database not open";
    return false;
  }
  Db::Transaction tx(tracks_);
  if (!tx.begin(error)) return false;
  std::string localError;
  if (!convertTrackPathsLocked(root, style, PathConversionMode::LegacyV1,
                               &localError)) {
    tx.rollback();
    if (error != nullptr) *error = "tracks path migration failed: " + localError;
    return false;
  }
  // No version stamp here: openTracksLocked() lets schema::applyTracks() stamp
  // kVersion only after the column reconcile and this conversion both
  // succeeded. The conversion is idempotent, so a crash between the commit and
  // the stamp is safe — the next launch sees the old version and runs it again
  // (already-relative rows are skipped).
  if (!tx.commit(error)) return false;
  log::line("db", "tracks.db schema v1 -> v2: path columns are library-relative");
  return true;
}

bool Library::repairStoredPathsLocked(const std::string& root,
                                      paths::Style style,
                                      std::string* error) {
  if (!tracks_.isOpen()) {
    if (error != nullptr) *error = "tracks database not open";
    return false;
  }
  Db::Transaction tx(tracks_);
  if (!tx.begin(error)) return false;
  std::string localError;
  if (!convertTrackPathsLocked(root, style, PathConversionMode::RepairV2,
                               &localError)) {
    tx.rollback();
    if (error != nullptr) *error = "tracks path repair failed: " + localError;
    return false;
  }
  if (!tx.commit(error)) return false;
  return true;
}

// ── reset and legacy maintenance ────────────────────────────────────────────

bool Library::resetLibraryData() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (!tracks_.isOpen()) return false;
  // The tracks wipe is one transaction; the config-side cleanup and the marker
  // happen after it commits, exactly like resetDatabase (Database.swift:1088-
  // 1113). The Swift comment explains why: a library switch must not slot in
  // between the phases, which the outer lock already prevents here.
  Transaction tx(*this, Transaction::Domain::Tracks);
  std::string error;
  if (!tx.begin(&error)) return false;
  const std::string wipe =
      "DELETE FROM playlist_tracks;"
      "DELETE FROM play_history;"
      "DELETE FROM playlists;"
      "DELETE FROM tracks;";
  if (!tracks_.exec(wipe, &error)) {
    tx.rollback();
    log::line("db", "reset failed: " + error);
    return false;
  }
  if (!tx.commit(&error)) {
    log::line("db", "reset commit failed: " + error);
    return false;
  }
  clearLegacyConfigTables();
  // A reset is a promise that the library is gone: mark the migration done so
  // a later launch cannot copy the pre-split rows back (Database.swift:1112).
  setSetting(kSplitMigrationDoneKey, "1");
  return true;
}

bool Library::clearLegacyConfigTables() {
  if (!config_.isOpen()) return false;
  // These tables only exist in pre-split databases; "no such table" on a fresh
  // install is expected. Each DELETE runs separately so one absent table cannot
  // stop the others from being cleared (Database.swift:1121-1135).
  static const char* const kLegacyTables[] = {"playlist_tracks", "play_history",
                                              "playlists", "tracks"};
  for (const char* table : kLegacyTables) {
    std::string ignored;
    config_.exec(std::string("DELETE FROM ") + table, &ignored);
  }
  std::string ignored;
  config_.exec("DELETE FROM imported_symlinks", &ignored);
  return true;
}

bool Library::migrateLegacyTracks() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  const bool migrated = migrateLegacyTracksImpl();
  // Database.swift registered normalizePlayHistoryDurations as a defer: it ran
  // on every path through migrateToSplitDb, including the early returns.
  normalizePlayHistoryDurations();
  return migrated;
}

bool Library::migrateLegacyTracksImpl() {
  if (!config_.isOpen() || !tracks_.isOpen()) return false;
  if (markerIsSet(getSetting(kSplitMigrationDoneKey))) return true;

  // Attach the legacy config DB read-only to the tracks connection for the
  // cross-database SELECT (Database.swift:413-426). ATTACH is only legal
  // outside a transaction, so it happens before BEGIN.
  std::string error;
  {
    auto attach = tracks_.prepare("ATTACH DATABASE ? AS legacy", &error);
    if (!attach) {
      log::line("db", "migration: ATTACH prepare failed: " + error);
      return false;
    }
    attach->bind(1, config_.path());
    if (!attach->run(&error)) {
      log::line("db", "migration: ATTACH failed: " + error);
      return false;
    }
  }
  Detached detach{&tracks_};

  // Does the legacy DB hold a tracks table with rows at all?
  const int64_t legacyCount =
      queryInt(tracks_, "SELECT COUNT(*) FROM legacy.tracks", {});
  // Nothing to migrate: do NOT set the marker, so a user who downgrades
  // (writing a legacy DB again) still gets the library across
  // (Database.swift:396-398).
  if (legacyCount <= 0) return true;

  const int64_t destCount =
      queryInt(tracks_, "SELECT COUNT(*) FROM main.tracks", {});
  if (destCount > 0) {
    // Already migrated: remember it so the reset path never re-imports the old
    // rows (Database.swift:400-411).
    setSetting(kSplitMigrationDoneKey, "1");
    return true;
  }

  // Copy with FKs off so table order does not matter; restored afterwards.
  tracks_.exec("PRAGMA foreign_keys=OFF", &error);
  ForeignKeysRestored restoreForeignKeys{&tracks_};

  static const char* const kTables[] = {"tracks", "playlists", "playlist_tracks",
                                        "play_history"};
  Transaction tx(*this, Transaction::Domain::Tracks);
  if (!tx.begin(&error)) return false;
  for (const char* table : kTables) {
    const std::vector<std::string> columns = sharedTableColumns(tracks_, table);
    if (columns.empty()) {
      log::line("db", std::string("migration skipped ") + table +
                          ": no shared columns");
      continue;
    }
    const std::string list = join(columns, ", ");
    const std::string sql = std::string("INSERT INTO main.") + table + " (" + list +
                            ") SELECT " + list + " FROM legacy." + table;
    if (!tracks_.exec(sql, &error)) {
      log::line("db", std::string("migration copy failed for ") + table + ": " +
                          error);
      tx.rollback();
      return false;
    }
  }
  // The pre-split config DB stored absolute paths (it was machine-local). The
  // copied rows now live in the travelling tracks DB, so convert them to the
  // same library-relative form a fresh import writes (D6). This reuses the
  // exact v1 -> v2 conversion, inside the same transaction.
  if (!convertTrackPathsLocked(libraryRoot_, pathStyle_,
                               PathConversionMode::LegacyV1, &error)) {
    log::line("db", "migration path conversion failed: " + error);
    tx.rollback();
    return false;
  }
  // Keep AUTOINCREMENT sequences above the copied ids so future inserts (which
  // pass no rowid) never collide with them (Database.swift:460-474).
  for (const char* table : kTables) {
    const std::string sql =
        std::string("DELETE FROM main.sqlite_sequence WHERE name = '") + table +
        "'; INSERT INTO main.sqlite_sequence(name, seq) SELECT '" + table +
        "', COALESCE(MAX(id), 0) FROM main." + table;
    if (!tracks_.exec(sql, &error)) {
      log::line("db", std::string("migration sequence failed for ") + table +
                          ": " + error);
      tx.rollback();
      return false;
    }
  }
  if (!tx.commit(&error)) {
    log::line("db", "migration commit failed: " + error);
    return false;
  }
  setSetting(kSplitMigrationDoneKey, "1");
  log::line("db", "migrated " + std::to_string(legacyCount) +
                      " legacy track rows to the split tracks DB");
  return true;
}

bool Library::normalizePlayHistoryDurations() {
  std::lock_guard<std::recursive_mutex> lock(mutex_);
  if (!tracks_.isOpen()) return false;
  if (markerIsSet(getSetting(kPlayHistoryClampedKey))) return true;
  Transaction tx(*this, Transaction::Domain::Tracks);
  std::string error;
  if (!tx.begin(&error)) return false;
  // playedMs is real listening time accumulated across seeks, so a session can
  // exceed the file length; this repairs rows written before the clamp existed
  // (Database.swift:486-522). Unknown durations (0) are left alone.
  const std::string sql =
      "UPDATE play_history "
      "SET duration_seconds = ("
      "SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id) "
      "WHERE duration_seconds > ("
      "SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id) "
      "AND (SELECT t.duration FROM tracks t WHERE t.id = play_history.track_id) > 0";
  if (!tracks_.exec(sql, &error)) {
    tx.rollback();
    log::line("db", "play history normalization failed: " + error);
    return false;
  }
  if (!tx.commit(&error)) {
    log::line("db", "play history normalization commit failed: " + error);
    return false;
  }
  // A failed settings write does not fail the repair; the next launch simply
  // scans again.
  setSetting(kPlayHistoryClampedKey, "1");
  return true;
}

}  // namespace fp
