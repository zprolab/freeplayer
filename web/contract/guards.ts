// Runtime guards for values that cross the bridge. TypeScript cannot verify
// what native actually sent, so every payload the app depends on passes one of
// these before it reaches state. Failures are loud and name the method: silent
// shape drift was the root cause of three P0 bugs in the 1.x/2.0 web layer.

import type {
  EqState,
  LoudnessStatus,
  PlatformId,
  Playlist,
  PluginManifest,
  SettingValue,
  SetupState,
  StatsSummary,
  Track,
  TrackId,
} from './models';

export class BridgeContractError extends Error {
  readonly method: string;

  constructor(method: string, detail: string) {
    super(`${method}: ${detail}`);
    this.name = 'BridgeContractError';
    this.method = method;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(method: string, detail: string): never {
  throw new BridgeContractError(method, detail);
}

function readString(record: Record<string, unknown>, key: string, method: string): string {
  const value = record[key];
  if (typeof value !== 'string') fail(method, `expected string at .${key}, got ${describe(value)}`);
  return value;
}

function readNumber(record: Record<string, unknown>, key: string, method: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(method, `expected finite number at .${key}, got ${describe(value)}`);
  }
  return value;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

/** Parse one track row. Unknown extra columns are ignored (the core may add
 *  columns without a web change); declared columns must have the right type. */
export function parseTrack(value: unknown, method = 'getTrack'): Track {
  if (!isRecord(value)) fail(method, `expected a track object, got ${describe(value)}`);
  return {
    id: readNumber(value, 'id', method) as TrackId,
    title: readString(value, 'title', method),
    artist: readString(value, 'artist', method),
    album: readString(value, 'album', method),
    track_number: readOptionalNumber(value, 'track_number'),
    disc_number: readOptionalNumber(value, 'disc_number'),
    genre: readOptionalString(value, 'genre'),
    year: readOptionalNumber(value, 'year'),
    duration: readNumber(value, 'duration', method),
    file_path: readString(value, 'file_path', method),
    file_name: readString(value, 'file_name', method),
    file_size: readOptionalNumber(value, 'file_size') ?? 0,
    file_format: readOptionalString(value, 'file_format'),
    bitrate: readOptionalNumber(value, 'bitrate'),
    sample_rate: readOptionalNumber(value, 'sample_rate'),
    channels: readOptionalNumber(value, 'channels'),
    cover_path: readOptionalString(value, 'cover_path'),
    replaygain_gain: readOptionalNumber(value, 'replaygain_gain') ?? 0,
    replaygain_peak: readOptionalNumber(value, 'replaygain_peak') ?? 0,
    loudness_lufs: readOptionalNumber(value, 'loudness_lufs'),
    loudness_peak: readOptionalNumber(value, 'loudness_peak'),
    loudness_failed: readOptionalNumber(value, 'loudness_failed') ?? 0,
    loudness_measured_at: readOptionalString(value, 'loudness_measured_at'),
    meta_source: readOptionalString(value, 'meta_source') as Track['meta_source'],
    cover_source: readOptionalString(value, 'cover_source') as Track['cover_source'],
    lyrics_source: readOptionalString(value, 'lyrics_source') as Track['lyrics_source'],
    lrc_path: readOptionalString(value, 'lrc_path'),
    imported_at: readOptionalString(value, 'imported_at') ?? '',
    updated_at: readOptionalString(value, 'updated_at') ?? '',
  };
}

export function parseTracks(value: unknown, method = 'getTracks'): Track[] {
  if (!Array.isArray(value)) fail(method, `expected an array, got ${describe(value)}`);
  return value.map((row) => parseTrack(row, method));
}

export function parseTrackOrNull(value: unknown, method = 'getTrack'): Track | null {
  if (value === null || value === undefined) return null;
  return parseTrack(value, method);
}

export function parsePlaylists(value: unknown, method = 'getPlaylists'): Playlist[] {
  if (!Array.isArray(value)) fail(method, `expected an array, got ${describe(value)}`);
  return value.map((row, index) => {
    if (!isRecord(row)) fail(method, `expected a playlist object at [${index}]`);
    return {
      id: readNumber(row, 'id', method) as Playlist['id'],
      name: readString(row, 'name', method),
      description: readOptionalString(row, 'description'),
      created_at: readOptionalString(row, 'created_at') ?? '',
      updated_at: readOptionalString(row, 'updated_at') ?? '',
      track_count: readOptionalNumber(row, 'track_count') ?? undefined,
    };
  });
}

export function parseSetupState(value: unknown, method = 'isSetup'): SetupState {
  if (!isRecord(value)) fail(method, `expected a setup object, got ${describe(value)}`);
  const setup = value['setup'];
  if (typeof setup !== 'boolean') fail(method, `expected boolean at .setup, got ${describe(setup)}`);
  return { setup, libraryDir: readOptionalString(value, 'libraryDir') };
}

export function parsePlatform(value: unknown, method = 'getPlatform'): PlatformId {
  if (typeof value !== 'string' || value.length === 0) {
    fail(method, `expected a platform string, got ${describe(value)}`);
  }
  return value;
}

export function parseSettingValue(value: unknown, method = 'getSetting'): SettingValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return fail(method, `expected a primitive setting value, got ${describe(value)}`);
}

export function parseNumber(value: unknown, method: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(method, `expected a finite number, got ${describe(value)}`);
  }
  return value;
}

export function parseBoolean(value: unknown, method: string): boolean {
  if (typeof value !== 'boolean') fail(method, `expected a boolean, got ${describe(value)}`);
  return value;
}

export function parseStatsSummary(value: unknown, method = 'getStats'): StatsSummary {
  if (!isRecord(value)) fail(method, `expected a stats object, got ${describe(value)}`);
  const rows = (key: string): unknown[] => (Array.isArray(value[key]) ? (value[key] as unknown[]) : []);
  return {
    totalTracks: readOptionalNumber(value, 'totalTracks') ?? 0,
    totalDuration: readOptionalNumber(value, 'totalDuration') ?? 0,
    totalPlays: readOptionalNumber(value, 'totalPlays') ?? 0,
    uniqueTracks: readOptionalNumber(value, 'uniqueTracks') ?? 0,
    uniqueTracksPlayed: readOptionalNumber(value, 'uniqueTracksPlayed') ?? readOptionalNumber(value, 'uniqueTracks') ?? 0,
    totalTime: readOptionalNumber(value, 'totalTime') ?? 0,
    topTracks: rows('topTracks') as StatsSummary['topTracks'],
    topArtists: rows('topArtists') as StatsSummary['topArtists'],
    dailyStats: rows('dailyStats') as StatsSummary['dailyStats'],
  };
}

export function parseLoudnessStatus(value: unknown, method = 'loudnessStatus'): LoudnessStatus {
  if (!isRecord(value)) fail(method, `expected a loudness object, got ${describe(value)}`);
  return {
    total: readOptionalNumber(value, 'total') ?? 0,
    measured: readOptionalNumber(value, 'measured') ?? 0,
    pending: readOptionalNumber(value, 'pending') ?? 0,
    failed: readOptionalNumber(value, 'failed') ?? 0,
  };
}

export function parseEqState(value: unknown, method = 'getEqState'): EqState | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) fail(method, `expected an eq object, got ${describe(value)}`);
  const gains = value['gains'];
  if (!Array.isArray(gains) || gains.some((gain) => typeof gain !== 'number' || !Number.isFinite(gain))) {
    fail(method, 'expected a finite number array at .gains');
  }
  return {
    enabled: value['enabled'] === true,
    gains: gains as number[],
    preset: readOptionalString(value, 'preset'),
  };
}

export function parsePlugins(value: unknown, method = 'listPlugins'): PluginManifest[] {
  if (!Array.isArray(value)) fail(method, `expected an array, got ${describe(value)}`);
  return value.map((row, index) => {
    if (!isRecord(row)) fail(method, `expected a plugin object at [${index}]`);
    return {
      id: readString(row, 'id', method),
      name: readString(row, 'name', method),
      version: readString(row, 'version', method),
      main: readOptionalString(row, 'main') ?? undefined,
      builtin: row['builtin'] === true,
      ...row,
    };
  });
}
