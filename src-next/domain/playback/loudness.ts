import type { Track } from '@next/contract/models';

// Loudness normalization maths — one definition shared by playback and the UI.
//
// ReplayGain tags are optional and absent on most libraries, so "Dynamic
// Volume" measures each track once (native, BS.1770-style integrated loudness)
// and stores the result on the row; this module turns that measurement plus the
// user's target into the gain the audio graph applies.
//
// Units are LUFS (BS.1770 "LKFS"): a full-scale 1 kHz sine reads about -3 LUFS.
// The -18 LUFS default is the ReplayGain 2.0 reference, so already-tagged
// libraries and this feature agree.
//
// Gain is peak-limited: a quiet-but-peaky master must not be pushed into
// clipping to reach the target. The ceiling is -1 dBFS, slightly below full
// scale to leave room for the sample-peak approximation.

/** Default target loudness, in LUFS. ReplayGain 2.0's reference level. */
export const DEFAULT_TARGET_DB = -18;

/** Range and granularity of the target-level control. */
export const TARGET_MIN_DB = -30;
export const TARGET_MAX_DB = -6;
export const TARGET_STEP_DB = 1;

/** Peak ceiling the normalized signal may reach (dBFS). */
export const PEAK_CEILING_DB = -1;

/** Hard cap on how far a single track may be pushed up or down. */
export const GAIN_LIMIT_DB = 24;

/** Where a track's gain came from: measured (`dynamic`), file tag (`tag`), or nothing. */
export type GainSource = 'dynamic' | 'tag' | 'none';

/** The `tracks` columns loudness normalization reads. */
export type LoudnessTrack = Pick<Track, 'loudness_lufs' | 'loudness_peak' | 'replaygain_gain'>;

/** Resolved gain and its provenance. */
export interface GainResult {
  gainDb: number;
  source: GainSource;
}

/** Dynamic Volume settings that affect the resolved gain. */
export interface GainSettings {
  enabled?: boolean;
  targetDb?: number;
}

/** Read a stored numeric column; null/undefined/''/junk all mean "not available". */
function finiteOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Read one field from an untrusted reply; partial responses must not throw. */
function field(source: unknown, key: string): unknown {
  if (source === undefined || source === null) return undefined;
  return (source as Record<string, unknown>)[key];
}

/** Clamp a target to the range the UI exposes. Non-finite input keeps the default. */
export function clampTargetDb(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TARGET_DB;
  return Math.min(Math.max(n, TARGET_MIN_DB), TARGET_MAX_DB);
}

/**
 * Parse a stored target. Settings are stored as strings, and a value from an
 * older/newer build (or a hand-edited DB) must not poison the graph gain with
 * NaN — the same failure class setGain/setVolume already guard against.
 */
export function parseTargetDb(stored: unknown): number {
  if (stored === undefined || stored === null || stored === '') return DEFAULT_TARGET_DB;
  return clampTargetDb(typeof stored === 'string' ? parseFloat(stored) : stored);
}

/**
 * Gain in dB that brings a measured track to `targetDb`, with peak protection.
 *
 * Returns null when there is no usable measurement (either column missing or
 * non-numeric) — callers must fall back to the file's own ReplayGain tag then.
 * The result is rounded to 0.1 dB: the graph ramps the gain anyway and the UI
 * shows it, so sub-0.1 dB precision is noise.
 */
export function gainForMeasurement(lufs: unknown, peak: unknown, targetDb: unknown): number | null {
  const loudness = finiteOrNull(lufs);
  if (loudness === null) return null;
  const target = clampTargetDb(targetDb);
  let gainDb = target - loudness;
  const peakLinear = finiteOrNull(peak);
  if (peakLinear !== null && peakLinear > 0) {
    const peakLimited = PEAK_CEILING_DB - 20 * Math.log10(peakLinear);
    gainDb = Math.min(gainDb, peakLimited);
  }
  const bounded = Math.min(Math.max(gainDb, -GAIN_LIMIT_DB), GAIN_LIMIT_DB);
  return Math.round(bounded * 10) / 10;
}

/**
 * The gain a track should be played at, and where it came from.
 *
 * - `dynamic`: measured loudness normalized to the target (feature enabled).
 * - `tag`: the file's own ReplayGain tag. Used when dynamic volume is off, and
 *   as the fallback for a track that has not been measured yet.
 * - `none`: nothing to apply.
 */
export function gainForTrack(
  track: LoudnessTrack | null | undefined,
  { enabled = false, targetDb = DEFAULT_TARGET_DB }: GainSettings = {},
): GainResult {
  if (!track) return { gainDb: 0, source: 'none' };

  if (enabled) {
    const dynamic = gainForMeasurement(track.loudness_lufs, track.loudness_peak, targetDb);
    if (dynamic !== null) return { gainDb: dynamic, source: 'dynamic' };
  }

  const tagGain = finiteOrNull(track.replaygain_gain);
  if (tagGain !== null && tagGain !== 0) {
    return {
      gainDb: Math.min(Math.max(tagGain, -GAIN_LIMIT_DB), GAIN_LIMIT_DB),
      source: 'tag',
    };
  }
  return { gainDb: 0, source: 'none' };
}

/** `+2.1 dB` / `-3.0 dB` / `0.0 dB`, with a true minus sign. */
export function formatGainDb(gainDb: unknown): string {
  const n = Number(gainDb);
  if (!Number.isFinite(n)) return '—';
  const rounded = Math.round(n * 10) / 10;
  if (rounded === 0) return '0.0 dB';
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)} dB`;
}

/** `-17.8 LUFS`. */
export function formatLufs(lufs: unknown): string {
  // null/''/undefined mean "not measured", not zero — Number(null) is 0.
  if (lufs === undefined || lufs === null || lufs === '') return '—';
  const n = Number(lufs);
  if (!Number.isFinite(n)) return '—';
  return `${n.toFixed(1)} LUFS`;
}

/** True when a row carries a measurement the player can normalize from. */
export function hasLoudnessMeasurement(track: { loudness_lufs?: unknown } | null | undefined): boolean {
  return finiteOrNull(track?.loudness_lufs) !== null;
}

/** Percentage of the library measured, for the settings progress line. */
export function measuredPercent(status: unknown): number {
  const total = Number(field(status, 'total')) || 0;
  const measured = Number(field(status, 'measured')) || 0;
  if (total <= 0) return 0;
  return Math.min(Math.round((measured / total) * 100), 100);
}

/** One counter from the shell's status reply; missing/negative/non-numeric read as 0. */
function counter(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Normalize the shell's loudness counters into four numbers.
 *
 * The bridge serialises NSNumbers, so the reply is already numeric, but a
 * missing/partial reply (older shell, failed call) must not leave `undefined`
 * in the UI's arithmetic — every consumer gets 0.
 */
export function normalizeLoudnessStatus(raw: unknown): {
  total: number;
  measured: number;
  pending: number;
  failed: number;
} {
  return {
    total: counter(field(raw, 'total')),
    measured: counter(field(raw, 'measured')),
    pending: counter(field(raw, 'pending')),
    failed: counter(field(raw, 'failed')),
  };
}
