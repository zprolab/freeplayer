-- FreePlayer config database schema (settings and machine-local state).
--
-- This file is the single source of truth for the config DB DDL: it is
-- compiled into the C++ core and must stay byte-for-byte equivalent to the
-- Swift shell's schema during the migration (enforced by the schema contract
-- test). PRAGMA user_version tracks the schema version; see fp/schema.hpp.

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS imported_symlinks (
 lib_path TEXT PRIMARY KEY, target TEXT NOT NULL);
