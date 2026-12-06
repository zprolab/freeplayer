// FreePlayer core — library data layer (port of shell/Sources/Core/Database.swift).
//
// The Swift shell kept one facade over TWO SQLite databases, and the split is
// load-bearing, so it is preserved here:
//   * config DB  — settings + imported_symlinks (machine-local state; lives in
//                  Application Support / %LOCALAPPDATA%, Database.swift:18-20);
//   * tracks DB  — tracks, playlists, playlist_tracks, play_history (travelling
//                  with the library directory, Database.swift:21-23).
//
// Row shape contract: the renderer reads `SELECT * FROM tracks` rows directly
// through the bridge, so result objects keep SQLite's column names, column
// order, JSON null for NULL, and SQLite's own INTEGER/FLOAT typing (rowids must
// not turn into 1.0 in JS). This class returns fp::Json objects rather than
// C++ structs for exactly that reason.
//
// Path contract (D6, shared library on an external drive): `tracks.file_path`,
// `cover_path` and `lrc_path` are stored RELATIVE to the library root ('/'
// separated) so a library opened on macOS and Windows points at the same files;
// every public Library method still takes and returns ABSOLUTE host paths,
// because the renderer, the media:// scheme handler and the media helpers all
// speak absolute paths. The translation happens in library.cpp (see the D6
// helper block near the end of the class); the config DB's imported_symlinks
// table is machine-local and keeps absolute paths.
//
// Threading contract: every public method takes mutex_ (the recursive lock is
// the C++ equivalent of Database.swift's NSRecursiveLock `dbLock`). A
// connection is only touched while that lock is held, so close()/switchTracks()
// can never free a handle another thread is preparing a statement on
// (Database.swift:25-41). Transaction also holds the lock for its whole scope.
//
// Error convention: read-only queries degrade to `null`/empty arrays, and
// mutations return false, matching Database.swift's null-safe behaviour against
// a closed database (Database.swift:12-13 "All functions are null-safe against
// a closed DB"). The lifecycle calls are the exception: they take an optional
// `std::string* error` because the host needs a reason at startup.
#pragma once

#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

#include "fp/db.hpp"
#include "fp/json.hpp"
#include "fp/paths.hpp"

namespace fp {

class Library {
 public:
  Library();
  ~Library();
  Library(const Library&) = delete;
  Library& operator=(const Library&) = delete;

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /// Open the config DB and apply the config schema (idempotent). The parent
  /// directory is created when missing — sqlite3 creates a file but not its
  /// directory (Database.swift:199-201). Re-opening replaces the connection.
  bool openConfig(const std::string& path, std::string* error = nullptr);

  /// Open the tracks DB at an explicit path and apply the tracks schema. The
  /// library root used for the D6 stored-path translation is the parent
  /// directory of `path` (a tracks DB always lives at `<root>/tracks.db`).
  ///
  /// An existing database is reconciled before it is stamped current:
  ///   1. columns the shipped DDL declares but the file lacks are added
  ///      (released 1.x libraries were never stamped and gained columns over
  ///      releases, and CREATE TABLE IF NOT EXISTS can never add one);
  ///   2. when the recorded version predates D6 (v0/v1, including a v1.3.1
  ///      library that never wrote user_version) the absolute path columns are
  ///      migrated to library-relative form, and when the version is current
  ///      but the file was stamped by the broken v2-alpha build (columns were
  ///      missing, rows still absolute) the under-root absolute rows are
  ///      repaired without touching out-of-root/tampered values;
  ///   3. only after 1-2 succeed does schema::applyTracks() run the DDL and
  ///      stamp kVersion.
  /// Any failure closes the database and returns false with the reason.
  /// Callers that start from `library_dir` should use switchTracks() instead:
  /// only that variant runs the legacy split-database migration and the
  /// play-history clamp.
  bool openTracks(const std::string& path, std::string* error = nullptr);

  /// Point the tracks DB at `<libraryDir>/tracks.db`, closing and re-opening
  /// only when the path actually changed (Database.swift:332-355). After a
  /// successful open it runs the one-shot pre-split migration (including the
  /// D6 relative-path conversion of the copied rows) and the play history
  /// clamp, exactly like switchTracksDb() did.
  bool switchTracks(const std::string& libraryDir, std::string* error = nullptr);

  /// Close both connections. Safe to call repeatedly and safe on a closed
  /// database (Database.swift:544-567).
  void closeAll();

  bool configOpen() const;
  bool tracksOpen() const;
  std::string configPath() const;
  std::string tracksPath() const;

  /// Scoped BEGIN IMMEDIATE/COMMIT/ROLLBACK on one connection, holding the
  /// recursive lock for its lifetime. Ports inTracksTransaction /
  /// inConfigTransaction (Database.swift:984-1023): a body that throws leaves
  /// the object un-committed and the destructor rolls back, so a failed
  /// statement can never take another writer's rows with it.
  ///
  ///   Library::Transaction tx(library, Library::Transaction::Domain::Tracks);
  ///   if (!tx.begin(&error)) return false;
  ///   ... calls into library ...
  ///   return tx.commit(&error);
  class Transaction {
   public:
    enum class Domain { Tracks, Config };

    Transaction(Library& library, Domain domain);
    ~Transaction();
    Transaction(const Transaction&) = delete;
    Transaction& operator=(const Transaction&) = delete;

    bool begin(std::string* error = nullptr);
    bool commit(std::string* error = nullptr);
    void rollback();

   private:
    Db& connection();

    Library& library_;
    Domain domain_;
    std::unique_lock<std::recursive_mutex> lock_;
    bool active_ = false;
  };

  // ── settings (config DB) ──────────────────────────────────────────────────

  /// Stored text, or JSON null when the key is missing
  /// (Database.swift:571-575). The settings table stores TEXT only.
  Json getSetting(const std::string& key);

  /// Upsert. `setSetting(key, Json())` deletes the key, which is what
  /// `Database.setSetting(key, nil)` meant (Database.swift:578-581).
  bool setSetting(const std::string& key, const std::string& value);
  bool setSetting(const std::string& key, const Json& value);
  bool deleteSetting(const std::string& key);

  // ── imported_symlinks (config DB) ─────────────────────────────────────────

  /// Trust record for a symlink the import pipeline created. The path policy
  /// (paths module) compares the CURRENT resolved target against this record;
  /// see Paths.swift:84-92. INSERT OR REPLACE (Database.swift:592-594).
  bool recordSymlink(const std::string& libPath, const std::string& target);
  /// Recorded target, or JSON null when the link was never recorded
  /// (Database.swift:585-589).
  Json symlinkTarget(const std::string& libPath);
  /// All records as an array of `{lib_path, target}`, ordered by lib_path.
  /// Used by the one-time backfill (Paths.swift:32-45).
  Json allSymlinks();

  // ── tracks (tracks DB) ────────────────────────────────────────────────────

  /// `SELECT * FROM tracks`, optionally filtered by a title/artist/album LIKE
  /// search and ordered by a whitelisted column. Unknown sort columns fall
  /// back to imported_at instead of being interpolated into SQL
  /// (Database.swift:598-611). `sortDir == "ASC"` is ascending, anything else
  /// descending, matching the Swift comparison exactly.
  Json getAllTracks(const std::string& search, const std::string& sortBy,
                    const std::string& sortDir);

  /// One `SELECT *` row, or JSON null when the id does not exist
  /// (Database.swift:613-616).
  Json getTrack(int64_t id);

  /// The import upsert (Database.swift:618-668): INSERT ... ON CONFLICT
  /// (file_path) DO UPDATE, including the user-edit, cover and loudness
  /// preservation rules. `inserted` (optional) reports whether a new row was
  /// created (`true`) or an existing file_path row was updated (`false`).
  bool upsertTrack(const Json& row, bool* inserted = nullptr);

  /// Apply a renderer edit payload (`{"id": n, "title": ...}`). Only the
  /// columns the UI is meant to edit are written; every other key is ignored,
  /// which closes the SQL-injection sink the Swift code documented at
  /// Database.swift:678-688. Returns false when no whitelisted column was
  /// supplied.
  // bypassUserProtection is for host-controlled resets (re-read tags from the
  // file); renderer/plugin edits must leave it false so user edits survive.
  bool updateTrack(const Json& payload, bool bypassUserProtection = false);

  /// DELETE by id; cascades to playlist_tracks and play_history through the
  /// foreign keys (schema 000_tracks.sql).
  bool deleteTrack(int64_t id);

  int64_t trackCount();
  double totalDuration();

  /// Rowid for a file path, 0 when the path is unknown. The import pipeline
  /// needs the id the upsert just assigned for lyrics/cover materialisation
  /// (Database.swift:670-676).
  int64_t trackIdByPath(const std::string& path);

  // Track media/provenance helpers used by the metadata, lyrics and cover
  // modules (Database.setTrackCover/setTrackLrc/... Database.swift:1025-1079).
  // A null path clears the reference AND its provenance source, because a
  // source describes a value that is no longer there.
  bool setTrackCover(int64_t trackId, const Json& coverPath,
                     const Json& source = Json());
  bool setTrackLrc(int64_t trackId, const Json& lrcPath,
                   const Json& source = Json());
  Json trackLrc(int64_t trackId);
  Json trackLyricsSource(int64_t trackId);
  bool setTrackMetaSource(int64_t trackId, const Json& source);
  bool clearTrackLrc(int64_t trackId);
  int64_t countTracksWithCover(const std::string& coverPath);

  // ── playlists (tracks DB) ────────────────────────────────────────────────

  /// Insert and return the new rowid, 0 on failure. The bridge replies with
  /// that bare number; it must never be the exec success flag
  /// (Database.swift:835-860).
  int64_t createPlaylist(const std::string& name, const Json& description);

  /// `SELECT * FROM playlists ORDER BY updated_at DESC`.
  Json getPlaylists();

  bool renamePlaylist(int64_t playlistId, const Json& name);
  bool deletePlaylist(int64_t playlistId);

  /// Append one track after the current tail (MAX(position)+1), or ignore it
  /// when it is already in the playlist. Positions restart at 0 for an empty
  /// playlist (Database.swift:866-872).
  bool addToPlaylist(int64_t playlistId, int64_t trackId);

  /// Append a batch AFTER the tail (Database.swift:874-885). The Swift bridge
  /// used to hardcode startAt 0, which duplicated positions on non-empty
  /// playlists and made ORDER BY position nondeterministic.
  bool addTracksToPlaylist(int64_t playlistId, const Json& trackIds);

  /// Replace the playlist contents atomically: DELETE + re-INSERT in one
  /// transaction, so a failure halfway cannot leave the playlist empty
  /// (Database.swift:917-935).
  bool setPlaylistTracks(int64_t playlistId, const Json& trackIds);

  bool removeFromPlaylist(int64_t playlistId, int64_t trackId);

  /// `t.*` plus `position` and `added_to_playlist_at`, ordered by position
  /// (Database.swift:937-941).
  Json getPlaylistTracks(int64_t playlistId);

  // ── history and stats (tracks DB) ────────────────────────────────────────

  /// Open a play session and return its play_history rowid, 0 on failure
  /// (Database.swift:1144-1156). The bridge's playStart replies with this id
  /// so playEnd knows which row to close.
  int64_t playStart(int64_t trackId);

  /// Close a session. `durationSeconds` is accumulated real listening time and
  /// can exceed the file length (seek back and listen again), so it is clamped
  /// to the track's own duration; percentages are clamped to 0..100 and
  /// non-finite input becomes 0 (Database.swift:1158-1173).
  bool playEnd(int64_t historyId, double durationSeconds, double playPercentage);

  /// Recent sessions joined with their track, newest first
  /// (Database.swift:814-818). The bridge validates the limit (1..1000).
  Json getPlayHistory(int64_t limit);

  /// The full Stats view payload (Database.swift:1175-1220): the four summary
  /// counters, `totalTime`, `uniqueTracksPlayed` and the topTracks/topArtists/
  /// dailyStats arrays. `metric == "time"` ranks by listening time, anything
  /// else by play count — only those two fixed orderings exist.
  Json getStats(const std::string& metric = "plays");

  /// Paginated, whitelisted query surface for the Extended Stats plugin
  /// (Database.swift:1231-1356). The caller supplies a view name, a search
  /// string, a per-view sort key and page bounds; SQL identifiers come from
  /// internal maps and only the search pattern and LIMIT/OFFSET are bound.
  /// Unknown views return an empty page; unknown sort keys fall back to that
  /// view's default order. search patterns escape LIKE wildcards so "100%" is
  /// a literal search.
  Json queryStats(const Json& params);

  // ── loudness bookkeeping (tracks DB) ─────────────────────────────────────

  /// Coverage counters `{total, measured, pending, failed}`
  /// (Database.swift:771-789).
  Json loudnessStatus();

  /// Tracks the sweep still has work for, oldest first, capped to [1, 50]
  /// (Database.swift:750-758). `retryFailed` first clears the "decoder rejected
  /// it" flags, which is what the explicit "Analyze now" action means
  /// (Database.swift:793-798, Loudness.swift:126-134). Rows are
  /// `{id, file_path}`.
  Json pendingLoudness(int64_t limit, bool retryFailed = false);

  /// One pending row, for measuring the track the user just started before the
  /// id-ordered sweep reaches it (Database.swift:760-769). JSON null when the
  /// row is missing, already measured or flagged failed.
  Json pendingLoudnessTrack(int64_t trackId);

  /// Store a measurement. Rejects non-finite values and non-positive ids so a
  /// broken decode can never poison the gain calculation
  /// (Database.swift:728-737).
  bool updateLoudness(int64_t trackId, double lufs, double peak);

  /// Flag a file the decoder rejected, so the sweep skips it until an explicit
  /// retry. Only pending rows are flagged (Database.swift:739-748).
  bool markLoudnessFailed(int64_t trackId);

  bool resetLoudnessFailures();

  // ── reset / legacy maintenance ───────────────────────────────────────────

  /// Remove every track, playlist, playlist row and play-history row, clear
  /// the pre-split legacy tables and the symlink trust records, then record the
  /// "migration done" marker so a later launch cannot resurrect the old rows
  /// (Database.swift:1081-1136). The tracks wipe is one transaction.
  bool resetLibraryData();

  /// One-shot copy of a pre-split library from the config DB into the tracks
  /// DB (Database.swift:357-484). Copies only the columns both schemas have,
  /// fixes AUTOINCREMENT sequences and records a marker; a no-op that sets the
  /// marker when the tracks DB already has rows. Always finishes with
  /// normalizePlayHistoryDurations(), mirroring the Swift `defer`.
  bool migrateLegacyTracks();

  /// Repair listening times written before the clamp existed
  /// (Database.swift:486-522). Guarded by a settings marker, so the 100k-row
  /// scan does not run on every launch.
  bool normalizePlayHistoryDurations();

 private:
  /// How convertTrackPathsLocked() treats unusual stored values.
  enum class PathConversionMode {
    /// Pre-D6 database: convert every recognised absolute value; an
    /// out-of-root legacy path becomes "missing" (the v1 contract).
    LegacyV1,
    /// Database already stamped v2 by the broken build: convert only absolute
    /// values under the current library root, leave everything else untouched.
    RepairV2,
  };

  // ── SQL plumbing ─────────────────────────────────────────────────────────
  // These assume the caller already holds mutex_. They are the C++ spelling of
  // runQueryOn/runExecOn (Database.swift:100-160) and keep the domain files
  // free of statement boilerplate.

  /// Rows as an array of objects; an empty array on any error (like the Swift
  /// helpers, which log and return []).
  Json queryAll(Db& db, const std::string& sql, const std::vector<Json>& params,
                std::string* error = nullptr);
  /// First row of queryAll(), or JSON null.
  Json queryOne(Db& db, const std::string& sql, const std::vector<Json>& params);
  int64_t queryInt(Db& db, const std::string& sql, const std::vector<Json>& params,
                   int64_t fallback = 0);
  double queryDouble(Db& db, const std::string& sql, const std::vector<Json>& params,
                     double fallback = 0.0);
  /// Execute a statement. Returns true when it reaches SQLITE_DONE.
  bool runSql(Db& db, const std::string& sql, const std::vector<Json>& params,
              std::string* error = nullptr);
  /// runSql() plus sqlite3_last_insert_rowid(): 0 on failure.
  int64_t runInsert(Db& db, const std::string& sql, const std::vector<Json>& params,
                    std::string* error = nullptr);

  static Json firstRow(const Json& rows);
  static Json makePage(const Json& rows, int64_t total, int64_t limit,
                       int64_t offset);
  /// `row[key]` when the key is present (including an explicit null), else
  /// `fallback` — matches Swift's `dictionary[key] ?? default` where an NSNull
  /// value does NOT take the default.
  static Json fieldOr(const Json& row, const char* key, const Json& fallback);

  /// Escape `\`, `%` and `_`, then wrap in `%…%` (Database.swift:1222-1229).
  static std::string likePattern(const std::string& raw);
  /// ASCII whitespace trim for the queryStats search term.
  static std::string trimSearch(const std::string& raw);
  /// Truncate to at most `maxCodepoints` UTF-8 code points (Swift's
  /// String.prefix counts extended grapheme clusters; code points are the
  /// closest allocation-free equivalent and never split a sequence).
  static std::string truncateSearch(const std::string& raw, size_t maxCodepoints);

  /// Shared by addTracksToPlaylist/setPlaylistTracks (Database.swift:887-915).
  /// Non-numeric ids are skipped and reported as a failure, like the Swift
  /// `guard let num = tid as? NSNumber`.
  bool insertPlaylistTracks(Db& db, int64_t playlistId, const Json& trackIds,
                            int64_t startAt, bool orIgnore);

  /// DELETE the pre-split tables from the config DB and forget the symlink
  /// trust records. Missing tables are expected on a fresh install, so each
  /// DELETE runs separately and errors are ignored (Database.swift:1119-1136).
  bool clearLegacyConfigTables();

  bool openConfigLocked(const std::string& path, std::string* error);
  bool openTracksLocked(const std::string& path, std::string* error);
  bool migrateLegacyTracksImpl();

  // ── D6 stored-path translation (tracks DB) ───────────────────────────────
  // tracks.db travels with the library directory (D6: an external drive opened
  // on macOS and Windows), so its path columns are stored RELATIVE to the
  // library root with '/' separators (fp::paths::toStoredRelative is the only
  // spelling of that rule). The public Library API is unchanged: every caller
  // (renderer bridge, media:// handler, import pipeline, media helpers) still
  // passes and receives absolute host paths. These helpers are the single
  // conversion boundary; they assume the caller holds mutex_.
  //
  // `libraryRoot_` is derived once when the tracks DB opens/switches: the
  // tracks DB always lives at `<libraryRoot>/tracks.db`, so the root is the
  // normalised parent directory of that path. `pathStyle_` is the host path
  // grammar (Posix on macOS/Linux/iOS, Windows on Windows), derived from the
  // platform implementation rather than a compile-time #ifdef.

  /// Absolute -> stored form for the NOT NULL file_path column. A value that
  /// is not inside the library (or is the root itself) becomes "" (missing):
  /// the boundary never invents a path.
  Json storedFilePath(const Json& absolute) const;
  /// Absolute -> stored form for the nullable cover_path/lrc_path columns.
  /// Null, empty and out-of-library values become JSON null.
  Json storedOptionalPath(const Json& absolute) const;
  /// Stored -> absolute for file_path; an unrepresentable/tampered value reads
  /// as "" (missing) instead of throwing.
  Json absoluteFilePath(const Json& stored) const;
  /// Stored -> absolute for cover_path/lrc_path; null/empty/tampered reads as
  /// JSON null.
  Json absoluteOptionalPath(const Json& stored) const;
  /// Convert the three path columns of one `SELECT *` row in place.
  void absolutizeTrackRow(Json& row) const;
  /// Convert every row of an array returned by queryAll(); non-arrays pass
  /// through unchanged.
  Json absolutizeTrackRows(const Json& rows) const;

  /// One-shot migration for a tracks DB that was written before D6: every
  /// absolute file_path/cover_path/lrc_path becomes relative to `root`.
  /// `mode` selects the legacy conversion (also marks out-of-root rows as
  /// missing, which is the v1 contract) or the v2 repair (only converts
  /// absolute values that resolve under `root` and leaves everything else
  /// byte-identical). Assumes an open transaction (the caller owns
  /// commit/rollback) and does not begin one.
  bool convertTrackPathsLocked(const std::string& root, paths::Style style,
                               PathConversionMode mode, std::string* error);
  /// v1 (or unversioned 1.x) -> v2 path migration: convert in one transaction.
  /// Stamping kVersion is deliberately NOT done here: the caller lets
  /// schema::applyTracks() stamp it only after this and the column reconcile
  /// both succeeded. A crash between the two is safe because this conversion is
  /// idempotent (already-relative rows are skipped) and the old version makes
  /// the next launch re-run it.
  bool migrateStoredPathsLocked(const std::string& root, paths::Style style,
                                std::string* error);
  /// Repair for a database stamped v2 by the pre-fix build while it was still
  /// missing columns and holding absolute rows: converts only absolute values
  /// rooted under `root`, leaves out-of-root/tampered values alone. Runs in its
  /// own transaction; unless there is anything to repair it writes nothing.
  bool repairStoredPathsLocked(const std::string& root, paths::Style style,
                               std::string* error);

  mutable std::recursive_mutex mutex_;
  Db config_;
  Db tracks_;
  /// Absolute, normalised library root (parent of the tracks DB); empty while
  /// the tracks DB is closed or could not be opened.
  std::string libraryRoot_;
  /// Path grammar of the current host; see fp::paths::Style.
  paths::Style pathStyle_ = paths::Style::Posix;
};

}  // namespace fp
