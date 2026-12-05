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

export interface ImportResult {
  imported: number;
  failed?: number;
  errors?: string[];
  [key: string]: unknown;
}

export interface ScanResult {
  files: string[];
  truncated?: boolean;
  [key: string]: unknown;
}

export type StatsMetric = 'tracks' | 'playlists' | 'history' | 'duration' | (string & {});

export interface StatsSummary {
  trackCount: number;
  playlistCount: number;
  playCount: number;
  [key: string]: unknown;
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
