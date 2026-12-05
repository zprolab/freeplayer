// Loudness normalization maths — one definition shared by playback and the UI.
//
// Why this exists: the ReplayGain tags a file carries are optional, only parsed
// for MP3/FLAC, and absent on most libraries. "Dynamic Volume" therefore
// measures every track once (native, BS.1770-style integrated loudness) and
// stores the result on the row; this module turns that measurement plus the
// user's target into the gain the graph applies.
//
// Units: loudness is LUFS (BS.1770 "LKFS"), which for a full-scale 1 kHz sine
// reads about -3 LUFS; the target default of -18 LUFS is the ReplayGain 2.0
// reference, chosen so already-tagged libraries and this feature agree.
//
// The gain is peak-limited: a quiet-but-peaky master (a classical recording, a
// drum-heavy pop master) must not be pushed into clipping to reach the target.
// The ceiling is -1 dBFS, a little below full scale to leave room for the
// sample-peak approximation.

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

/** Clamp a target to the range the UI exposes. Non-finite input keeps the default. */
export function clampTargetDb(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TARGET_DB;
  return Math.min(Math.max(n, TARGET_MIN_DB), TARGET_MAX_DB);
}

/**
 * Parse a stored target. Settings are stored as strings, and a value from an
 * older/newer build (or a hand-edited DB) must not poison the graph gain with
 * NaN — this is the same failure class setGain/setVolume already guard against.
 */
export function parseTargetDb(stored: unknown): number {
  if (stored === undefined || stored === null || stored === '') return DEFAULT_TARGET_DB;
  return clampTargetDb(typeof stored === 'string' ? parseFloat(stored) : stored);
}

function finiteOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Gain in dB that brings a measured track to `targetDb`, with peak protection.
 *
 * Returns null when there is no usable measurement (either column missing or
 * non-numeric) — callers must fall back to the file's own ReplayGain tag then.
 * The result is rounded to 0.1 dB: the graph ramps the gain anyway, and the UI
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
 *
 * `enabled` also accepts the raw stored setting shape via `config.enabled` only
 * being true/false — callers normalize booleans with settings.asBool.
 */
export interface LoudnessGainOptions {
  enabled?: boolean;
  targetDb?: number;
}

export function gainForTrack(
  track: any,
  { enabled = false, targetDb = DEFAULT_TARGET_DB }: LoudnessGainOptions = {},
): { gainDb: number; source: 'dynamic' | 'tag' | 'none' } {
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
export function hasLoudnessMeasurement(track: any): boolean {
  return finiteOrNull(track?.loudness_lufs) !== null;
}

/** Percentage of the library measured, for the settings progress line. */
export function measuredPercent(status: any): number {
  const total = Number(status?.total) || 0;
  const measured = Number(status?.measured) || 0;
  if (total <= 0) return 0;
  return Math.min(Math.round((measured / total) * 100), 100);
}

/**
 * Normalize the shell's loudness counters into three numbers.
 *
 * The bridge serialises NSNumbers, so the reply is already numeric, but a
 * missing/partial reply (older shell, failed call) must not leave `undefined`
 * in the UI's arithmetic — every consumer gets 0.
 */
export interface LoudnessStatus {
  total: number;
  measured: number;
  pending: number;
  failed: number;
}

export function normalizeLoudnessStatus(raw: any): LoudnessStatus {
  const total = Number(raw?.total);
  const measured = Number(raw?.measured);
  const pending = Number(raw?.pending);
  const failed = Number(raw?.failed);
  return {
    total: Number.isFinite(total) && total > 0 ? total : 0,
    measured: Number.isFinite(measured) && measured > 0 ? measured : 0,
    pending: Number.isFinite(pending) && pending > 0 ? pending : 0,
    failed: Number.isFinite(failed) && failed > 0 ? failed : 0,
  };
}
