import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TARGET_DB,
  GAIN_LIMIT_DB,
  PEAK_CEILING_DB,
  TARGET_MAX_DB,
  TARGET_MIN_DB,
  TARGET_STEP_DB,
  clampTargetDb,
  formatGainDb,
  formatLufs,
  gainForMeasurement,
  gainForTrack,
  hasLoudnessMeasurement,
  measuredPercent,
  normalizeLoudnessStatus,
  parseTargetDb,
} from '@next/domain/playback/loudness';
import type { LoudnessTrack } from '@next/domain/playback/loudness';

/** A row shape matching the `tracks` columns with nothing measured yet. */
function track(overrides: Partial<LoudnessTrack> = {}): LoudnessTrack {
  return { loudness_lufs: null, loudness_peak: null, replaygain_gain: 0, ...overrides };
}

describe('loudness target', () => {
  it('exposes the shared constants and clamps a target to the exposed range', () => {
    expect(DEFAULT_TARGET_DB).toBeGreaterThanOrEqual(TARGET_MIN_DB);
    expect(DEFAULT_TARGET_DB).toBeLessThanOrEqual(TARGET_MAX_DB);
    expect(TARGET_STEP_DB).toBe(1);
    expect(PEAK_CEILING_DB).toBe(-1);
    expect(GAIN_LIMIT_DB).toBe(24);

    expect(clampTargetDb(-18)).toBe(-18);
    expect(clampTargetDb(-100)).toBe(TARGET_MIN_DB);
    expect(clampTargetDb(0)).toBe(TARGET_MAX_DB);
    expect(clampTargetDb(TARGET_MIN_DB)).toBe(TARGET_MIN_DB);
    expect(clampTargetDb(TARGET_MAX_DB)).toBe(TARGET_MAX_DB);
    expect(clampTargetDb(Number.NaN)).toBe(DEFAULT_TARGET_DB);
    expect(clampTargetDb(Number.POSITIVE_INFINITY)).toBe(DEFAULT_TARGET_DB);
    expect(clampTargetDb('nonsense')).toBe(DEFAULT_TARGET_DB);
    expect(clampTargetDb(undefined)).toBe(DEFAULT_TARGET_DB);
    expect(clampTargetDb('12')).toBe(TARGET_MAX_DB);
  });

  it('parses stored strings without letting junk through', () => {
    expect(parseTargetDb(undefined)).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb(null)).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb('')).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb('-18')).toBe(-18);
    expect(parseTargetDb('-12.5')).toBe(-12.5);
    expect(parseTargetDb(-20)).toBe(-20);
    expect(parseTargetDb('-100')).toBe(TARGET_MIN_DB);
    expect(parseTargetDb('0')).toBe(TARGET_MAX_DB);
    expect(parseTargetDb('garbage')).toBe(DEFAULT_TARGET_DB);
    // A true minus sign (U+2212) is not parseFloat input: fall back, do not guess.
    expect(parseTargetDb('−12')).toBe(DEFAULT_TARGET_DB);
  });
});

describe('gainForMeasurement', () => {
  it('brings a measured track to the target', () => {
    expect(gainForMeasurement(-23.4, 0.25, -18)).toBe(5.4);
    expect(gainForMeasurement(-12.5, 0.25, -18)).toBe(-5.5);
  });

  it('limits the gain so a peaking master cannot clip', () => {
    // +10 dB would be needed, but a peak of 0.99 only leaves ~-0.9 dB headroom.
    expect(gainForMeasurement(-28, 0.99, -18)).toBeCloseTo(-0.9, 1);
    // A quiet, low-peak track is not limited.
    expect(gainForMeasurement(-28, 0.2, -18)).toBe(10);
  });

  it('caps extreme corrections in both directions', () => {
    expect(gainForMeasurement(-90, 0.01, 0)).toBe(GAIN_LIMIT_DB);
    expect(gainForMeasurement(-1, 0.0001, -30)).toBe(-GAIN_LIMIT_DB);
  });

  it('returns null for unusable loudness and ignores a missing peak', () => {
    expect(gainForMeasurement(null, 0.5, -18)).toBeNull();
    expect(gainForMeasurement(undefined, 0.5, -18)).toBeNull();
    expect(gainForMeasurement('', 0.5, -18)).toBeNull();
    expect(gainForMeasurement(Number.NaN, 0.5, -18)).toBeNull();
    expect(gainForMeasurement(Number.POSITIVE_INFINITY, 0.5, -18)).toBeNull();
    expect(gainForMeasurement('not a number', 0.5, -18)).toBeNull();
    // A missing, empty or zero peak means "no peak limiting possible".
    expect(gainForMeasurement(-24, null, -18)).toBe(6);
    expect(gainForMeasurement(-24, 0, -18)).toBe(6);
    expect(gainForMeasurement(-24, '', -18)).toBe(6);
  });

  it('rounds to 0.1 dB', () => {
    expect(gainForMeasurement(-20.04, 0.5, -18)).toBe(2);
    expect(gainForMeasurement(-20.06, 0.25, -18)).toBe(2.1);
    expect(gainForMeasurement(-18.04, null, -18)).toBe(0);
    expect(gainForMeasurement(-18.06, null, -18)).toBe(0.1);
  });
});

describe('gainForTrack', () => {
  const measured = track({ loudness_lufs: -22, loudness_peak: 0.5, replaygain_gain: -3 });

  it('prefers the measurement while dynamic volume is enabled', () => {
    expect(gainForTrack(measured, { enabled: true, targetDb: -18 })).toEqual({
      gainDb: 4,
      source: 'dynamic',
    });
    // The default target is the ReplayGain 2.0 reference.
    expect(gainForTrack(measured, { enabled: true })).toEqual({ gainDb: 4, source: 'dynamic' });
  });

  it('uses the file tag when dynamic volume is off', () => {
    expect(gainForTrack(measured, { enabled: false, targetDb: -18 })).toEqual({
      gainDb: -3,
      source: 'tag',
    });
    expect(gainForTrack(measured)).toEqual({ gainDb: -3, source: 'tag' });
  });

  it('falls back to the tag for a track that has not been measured yet', () => {
    const pending = track({ replaygain_gain: 2.5 });
    expect(gainForTrack(pending, { enabled: true })).toEqual({ gainDb: 2.5, source: 'tag' });
  });

  it('applies no gain when neither source exists', () => {
    expect(gainForTrack(track(), { enabled: true })).toEqual({ gainDb: 0, source: 'none' });
    expect(gainForTrack(track({ replaygain_gain: Number.NaN }), { enabled: true })).toEqual({
      gainDb: 0,
      source: 'none',
    });
    // A missing row is not an error.
    expect(gainForTrack(null, { enabled: true })).toEqual({ gainDb: 0, source: 'none' });
    expect(gainForTrack(undefined)).toEqual({ gainDb: 0, source: 'none' });
  });

  it('clamps a hostile stored tag', () => {
    expect(gainForTrack(track({ replaygain_gain: 900 })).gainDb).toBe(GAIN_LIMIT_DB);
    expect(gainForTrack(track({ replaygain_gain: -900 })).gainDb).toBe(-GAIN_LIMIT_DB);
  });
});

describe('display helpers', () => {
  it('formats gains with a true minus sign and one decimal', () => {
    expect(formatGainDb(2.06)).toBe('+2.1 dB');
    expect(formatGainDb(-3.04)).toBe('−3.0 dB');
    expect(formatGainDb(0)).toBe('0.0 dB');
    expect(formatGainDb(-0.04)).toBe('0.0 dB');
    expect(formatGainDb('1.25')).toBe('+1.3 dB');
    expect(formatGainDb(Number.NaN)).toBe('—');
    expect(formatGainDb(undefined)).toBe('—');
  });

  it('formats loudness and treats empty values as "not measured"', () => {
    expect(formatLufs(-17.84)).toBe('-17.8 LUFS');
    expect(formatLufs('-12.5')).toBe('-12.5 LUFS');
    expect(formatLufs(null)).toBe('—');
    expect(formatLufs(undefined)).toBe('—');
    expect(formatLufs('')).toBe('—');
    expect(formatLufs(Number.NaN)).toBe('—');
  });
});

describe('library status helpers', () => {
  it('detects measurements and computes progress', () => {
    expect(hasLoudnessMeasurement({ loudness_lufs: -17 })).toBe(true);
    expect(hasLoudnessMeasurement({ loudness_lufs: '-17.5' })).toBe(true);
    expect(hasLoudnessMeasurement({ loudness_lufs: null })).toBe(false);
    expect(hasLoudnessMeasurement({ loudness_lufs: Number.NaN })).toBe(false);
    expect(hasLoudnessMeasurement({})).toBe(false);
    expect(hasLoudnessMeasurement(null)).toBe(false);
    expect(hasLoudnessMeasurement(undefined)).toBe(false);

    expect(measuredPercent({ total: 10, measured: 4 })).toBe(40);
    expect(measuredPercent({ total: 3, measured: 1 })).toBe(33);
    expect(measuredPercent({ total: '10', measured: '5' })).toBe(50);
    expect(measuredPercent({ total: 10, measured: 12 })).toBe(100);
    expect(measuredPercent({ total: 0, measured: 0 })).toBe(0);
    expect(measuredPercent(null)).toBe(0);
  });

  it('normalizes the shell counters and zeroes partial replies', () => {
    const zero = { total: 0, measured: 0, pending: 0, failed: 0 };
    expect(
      normalizeLoudnessStatus({ total: '10', measured: '7', pending: '2', failed: '1' }),
    ).toEqual({ total: 10, measured: 7, pending: 2, failed: 1 });
    expect(normalizeLoudnessStatus(null)).toEqual(zero);
    expect(normalizeLoudnessStatus(undefined)).toEqual(zero);
    expect(normalizeLoudnessStatus({})).toEqual(zero);
    expect(
      normalizeLoudnessStatus({
        total: -1,
        measured: Number.NaN,
        pending: 'x',
        failed: Number.POSITIVE_INFINITY,
      }),
    ).toEqual(zero);
  });
});
