import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TARGET_DB, TARGET_MIN_DB, TARGET_MAX_DB,
  clampTargetDb, parseTargetDb, gainForMeasurement, gainForTrack,
  formatGainDb, formatLufs, hasLoudnessMeasurement, measuredPercent,
  normalizeLoudnessStatus,
} from '@/features/playback/loudness';
import { SETTING_KEYS as KEYS, SETTING_DEFAULTS as DEFAULTS } from '@/domain/settings/model';

// The partial rows below are deliberately incomplete: the helpers are specified
// to tolerate missing columns, so the literals are asserted to the row shape.
type LoudnessRow = NonNullable<Parameters<typeof gainForTrack>[0]>;

// Dynamic Volume: -18 LUFS reference (ReplayGain 2.0), peak-limited.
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
    expect(gainForMeasurement(-90, 0.01, 0)).toBe(24);
    expect(gainForMeasurement(-1, 0.0001, -30)).toBe(-24);
  });

  it('returns null without a usable measurement', () => {
    expect(gainForMeasurement(null, 0.5, -18)).toBeNull();
    expect(gainForMeasurement(undefined, 0.5, -18)).toBeNull();
    expect(gainForMeasurement('', 0.5, -18)).toBeNull();
    expect(gainForMeasurement(NaN, 0.5, -18)).toBeNull();
  });

  it('ignores a missing or zero peak (no peak limiting possible)', () => {
    expect(gainForMeasurement(-24, null, -18)).toBe(6);
    expect(gainForMeasurement(-24, 0, -18)).toBe(6);
  });

  it('rounds to 0.1 dB', () => {
    expect(gainForMeasurement(-20.04, 0.5, -18)).toBe(2);
    expect(gainForMeasurement(-20.06, 0.25, -18)).toBe(2.1);
  });
});

describe('target parsing and clamping', () => {
  it('clamps to the exposed range', () => {
    expect(clampTargetDb(-100)).toBe(TARGET_MIN_DB);
    expect(clampTargetDb(0)).toBe(TARGET_MAX_DB);
    expect(clampTargetDb(-18)).toBe(-18);
  });

  it('falls back to the default for junk', () => {
    expect(clampTargetDb(NaN)).toBe(DEFAULT_TARGET_DB);
    expect(clampTargetDb('nonsense')).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb(undefined)).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb(null)).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb('')).toBe(DEFAULT_TARGET_DB);
    expect(parseTargetDb('-18')).toBe(-18);
    expect(parseTargetDb('-12.5')).toBe(-12.5);
  });
});

describe('gainForTrack', () => {
  const measured = { id: 1, loudness_lufs: -22, loudness_peak: 0.5, replaygain_gain: -3 };

  it('prefers the measurement while dynamic volume is enabled', () => {
    expect(gainForTrack(measured, { enabled: true, targetDb: -18 }))
      .toEqual({ gainDb: 4, source: 'dynamic' });
  });

  it('uses the file tag when dynamic volume is off', () => {
    expect(gainForTrack(measured, { enabled: false, targetDb: -18 }))
      .toEqual({ gainDb: -3, source: 'tag' });
  });

  it('falls back to the tag for a track that has not been measured yet', () => {
    const pending = { id: 2, loudness_lufs: null, loudness_peak: null, replaygain_gain: 2.5 };
    expect(gainForTrack(pending, { enabled: true, targetDb: -18 }))
      .toEqual({ gainDb: 2.5, source: 'tag' });
  });

  it('applies no gain when neither source exists', () => {
    expect(gainForTrack({ id: 3 } as unknown as LoudnessRow, { enabled: true })).toEqual({ gainDb: 0, source: 'none' });
    expect(gainForTrack(null, { enabled: true })).toEqual({ gainDb: 0, source: 'none' });
  });

  it('clamps a hostile stored tag', () => {
    expect(gainForTrack({ replaygain_gain: 900 } as unknown as LoudnessRow, { enabled: false }).gainDb).toBe(24);
  });
});

describe('display helpers', () => {
  it('formats gains with a true minus sign and one decimal', () => {
    expect(formatGainDb(2.06)).toBe('+2.1 dB');
    expect(formatGainDb(-3.04)).toBe('−3.0 dB');
    expect(formatGainDb(0)).toBe('0.0 dB');
    expect(formatGainDb(NaN)).toBe('—');
  });

  it('formats loudness', () => {
    expect(formatLufs(-17.84)).toBe('-17.8 LUFS');
    expect(formatLufs(null)).toBe('—');
  });

  it('normalizes the shell counters and keeps the failed count', () => {
    expect(normalizeLoudnessStatus({ total: '10', measured: '7', pending: '2', failed: '1' }))
      .toEqual({ total: 10, measured: 7, pending: 2, failed: 1 });
    expect(normalizeLoudnessStatus(null)).toEqual({ total: 0, measured: 0, pending: 0, failed: 0 });
    expect(normalizeLoudnessStatus({ total: -1, measured: NaN }))
      .toEqual({ total: 0, measured: 0, pending: 0, failed: 0 });
  });

  it('detects measurements and computes progress', () => {
    expect(hasLoudnessMeasurement({ loudness_lufs: -17 })).toBe(true);
    expect(hasLoudnessMeasurement({ loudness_lufs: null })).toBe(false);
    expect(hasLoudnessMeasurement(null)).toBe(false);
    expect(measuredPercent({ total: 10, measured: 4 })).toBe(40);
    expect(measuredPercent({ total: 0, measured: 0 })).toBe(0);
    expect(measuredPercent(null)).toBe(0);
  });
});

// The stored default and the player's reference level are two declarations of
// the same number; they must not drift. The native settings allowlist also
// hardcodes the same -30…-6 window (FPBridge.swift), so a change here needs a
// matching change there.
describe('stored default agrees with the player', () => {
  it('dynamic volume defaults to the same -18 LUFS reference', () => {
    expect(Number(DEFAULTS[KEYS.dynamicVolumeTarget])).toBe(DEFAULT_TARGET_DB);
  });

  it('default target is inside the configurable range', () => {
    expect(DEFAULT_TARGET_DB).toBeGreaterThanOrEqual(TARGET_MIN_DB);
    expect(DEFAULT_TARGET_DB).toBeLessThanOrEqual(TARGET_MAX_DB);
  });
});
