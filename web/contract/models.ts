// Domain models as they cross the bridge. These are the shapes the C++ core
// serialises (`SELECT *` rows for tracks), not a wishlist: keep them in sync
// with core/src/core.cpp handlers and the guards in ./guards.ts.

export type TrackId = number;
export type PlaylistId = number;

export type MetaSource = 'file' | 'filename' | 'sidecar' | 'plugin' | 'user' | null;
export type PlatformId = 'macos' | 'ios' | 'android' | 'windows' | 'devhost' | (string & {});

/** A row of `tracks`. Paths are absolute in the renderer; the core stores them
 *  library-relative and resolves on read. */
export interface Track {
  id: TrackId;
  title: string;
  artist: string;
  album: string;
  track_number: number | null;
  disc_number: number | null;
  genre: string | null;
  year: number | null;
  duration: number;
  file_path: string;
  file_name: string;
  file_size: number;
  file_format: string | null;
  bitrate: number | null;
  sample_rate: number | null;
  channels: number | null;
  cover_path: string | null;
  replaygain_gain: number;
  replaygain_peak: number;
  loudness_lufs: number | null;
  loudness_peak: number | null;
  loudness_failed: number;
  loudness_measured_at: string | null;
  meta_source: MetaSource;
  cover_source: MetaSource;
  lyrics_source: MetaSource;
  lrc_path: string | null;
  imported_at: string;
  updated_at: string;
}

/** The fields a user/plugin may write through updateTrack. */
export interface TrackUpdate {
  id: TrackId;
  title?: string;
  artist?: string;
  album?: string;
  track_number?: number | null;
  disc_number?: number | null;
  genre?: string | null;
  year?: number | null;
}

export interface Playlist {
  id: PlaylistId;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  track_count?: number;
}

export interface SetupState {
  setup: boolean;
  libraryDir: string | null;
}

export type SettingValue = string | number | boolean | null;

export interface SettingWrite {
  key: string;
  value: string;
}

export interface ImportRequest {
  files: string[];
}

/** One per-file failure row, as serialised by core import appendError(). */
export interface ImportFailure {
  file: string;
  error: string;
}

/** The native importFiles batch reply (core/src/import/import.cpp). */
export interface ImportResult {
  imported: number;
  skipped: number;
  errors: ImportFailure[];
  error: string | null;
}

export interface ScanResult {
  files: string[];
  truncated?: boolean;
  [key: string]: unknown;
}

export type StatsMetric = 'tracks' | 'playlists' | 'history' | 'duration' | (string & {});

/** One play_history row joined with the track columns the history view renders
 *  (core/src/library/history_stats.cpp getPlayHistory). */
export interface HistoryRow {
  id: number;
  track_id: number;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number;
  play_percentage: number;
  title: string;
  artist: string;
  album: string;
  file_path: string;
  cover_path: string | null;
}

/** Rows of the host's built-in stats query (core/src/library/history_stats.cpp). */
export interface StatsTrackRow {
  id: number;
  title: string;
  artist: string;
  play_count: number;
  total_listen_time: number;
}

export interface StatsArtistRow {
  artist: string;
  play_count: number;
  total_listen_time: number;
}

export interface StatsDailyRow {
  date: string;
  total_time: number;
  plays: number;
}

/** The exact object `getStats` serialises; older keys are tolerated by the guard. */
export interface StatsSummary {
  totalTracks: number;
  totalDuration: number;
  totalPlays: number;
  uniqueTracks: number;
  uniqueTracksPlayed: number;
  totalTime: number;
  topTracks: StatsTrackRow[];
  topArtists: StatsArtistRow[];
  dailyStats: StatsDailyRow[];
}

export interface QueryStatsInput {
  metric?: string;
  range?: string;
  [key: string]: unknown;
}

export interface LoudnessStatus {
  total: number;
  measured: number;
  pending: number;
  failed: number;
}

export interface EqState {
  enabled: boolean;
  gains: number[];
  preset?: string | null;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  main?: string;
  builtin?: boolean;
  [key: string]: unknown;
}

export interface LoginItemSettings {
  openAtLogin: boolean;
  openAsHidden?: boolean;
}

export interface PlayEndInput {
  trackId: TrackId;
  startedAt?: string;
  durationSeconds?: number;
  playPercentage?: number;
}

export type MediaAction = 'playpause' | 'next' | 'previous';

/** Payload of the tray `onPlaybackControl` push. */
export interface PlaybackControlEvent {
  action: MediaAction;
}

/** Push channel used by the core's diagnostic/event sink for control events. */
export interface ControlPushEvent {
  event?: string;
  [key: string]: unknown;
}

export interface TrackChangedPushEvent {
  event: 'track-changed';
  trackId: TrackId | null;
}
