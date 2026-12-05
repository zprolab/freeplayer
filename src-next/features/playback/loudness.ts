// Loudness normalization maths used by playback and the UI.
//
// Backbone integration: the maths lives in `domain/playback/loudness.ts`; this
// module re-exports it under the names the UI already imports. One definition,
// no drift.
export {
  DEFAULT_TARGET_DB,
  TARGET_MIN_DB,
  TARGET_MAX_DB,
  TARGET_STEP_DB,
  PEAK_CEILING_DB,
  GAIN_LIMIT_DB,
  clampTargetDb,
  parseTargetDb,
  gainForMeasurement,
  gainForTrack,
  formatGainDb,
  formatLufs,
  hasLoudnessMeasurement,
  measuredPercent,
  normalizeLoudnessStatus,
} from '@/domain/playback/loudness';
export type { GainSource, GainResult, GainSettings } from '@/domain/playback/loudness';
export type { GainSettings as LoudnessGainOptions } from '@/domain/playback/loudness';

/** Shell coverage counters, as normalized by normalizeLoudnessStatus. */
export interface LoudnessStatus {
  total: number;
  measured: number;
  pending: number;
  failed: number;
}
