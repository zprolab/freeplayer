-- FreePlayer tracks database schema (lives inside the library directory).
--
-- Ported verbatim from shell/Sources/Core/Database.swift:262-301. Column names
-- are part of the JS API because the bridge returns `SELECT *` rows directly,
-- so this file is the single source of truth for both the C++ core and the
-- Swift shell during the migration.

CREATE TABLE IF NOT EXISTS tracks (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 title TEXT NOT NULL, artist TEXT DEFAULT 'Unknown Artist',
 album TEXT DEFAULT 'Unknown Album', track_number INTEGER, disc_number INTEGER,
 genre TEXT, year INTEGER, duration REAL NOT NULL DEFAULT 0,
 file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER DEFAULT 0,
 file_format TEXT, bitrate INTEGER, sample_rate INTEGER, channels INTEGER,
 cover_path TEXT, replaygain_gain REAL DEFAULT 0, replaygain_peak REAL DEFAULT 0,
 loudness_lufs REAL, loudness_peak REAL,
 loudness_failed INTEGER DEFAULT 0, loudness_measured_at DATETIME,
 meta_source TEXT, cover_source TEXT, lyrics_source TEXT,
 imported_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
 lrc_path TEXT);
CREATE TABLE IF NOT EXISTS play_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, track_id INTEGER NOT NULL,
 started_at DATETIME NOT NULL, ended_at DATETIME,
 duration_seconds REAL DEFAULT 0, play_percentage REAL DEFAULT 0,
 FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS playlists (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT,
 created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS playlist_tracks (
 id INTEGER PRIMARY KEY AUTOINCREMENT, playlist_id INTEGER NOT NULL, track_id INTEGER NOT NULL,
 position INTEGER NOT NULL DEFAULT 0, added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
 FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE,
 UNIQUE(playlist_id, track_id));
CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);
CREATE INDEX IF NOT EXISTS idx_tracks_imported_at ON tracks(imported_at);
CREATE INDEX IF NOT EXISTS idx_tracks_file_path ON tracks(file_path);
CREATE INDEX IF NOT EXISTS idx_tracks_cover_path ON tracks(cover_path);
CREATE INDEX IF NOT EXISTS idx_play_history_track ON play_history(track_id);
CREATE INDEX IF NOT EXISTS idx_play_history_started ON play_history(started_at);
CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist ON playlist_tracks(playlist_id);
CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id);
CREATE INDEX IF NOT EXISTS idx_playlist_tracks_composite ON playlist_tracks(playlist_id, position);
CREATE INDEX IF NOT EXISTS idx_tracks_artist_album ON tracks(artist, album);
CREATE INDEX IF NOT EXISTS idx_tracks_year ON tracks(year) WHERE year IS NOT NULL;
