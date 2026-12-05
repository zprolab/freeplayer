import { describe, expect, it } from 'vitest';

import {
  EQ_BANDS,
  EQ_BAND_SIGMA,
  EQ_MAX,
  EQ_MIN,
  EQ_PRESETS,
  EQ_STEP,
  eqOctaveAt,
  eqResponseDb,
  normalizePreset,
  sliderFrac,
} from '@next/domain/playback/eq';
import type { PresetName } from '@next/domain/playback/eq';

const BAND_COUNT = EQ_BANDS.length;

describe('EQ data', () => {
  it('exposes 10 octave-spaced bands and the slider limits', () => {
    expect(EQ_BANDS).toHaveLength(10);
    expect(EQ_BANDS[0]).toBe(31);
    expect(EQ_BANDS[BAND_COUNT - 1]).toBe(16000);
    for (let i = 1; i < BAND_COUNT; i += 1) {
      expect(EQ_BANDS[i]).toBeGreaterThan(EQ_BANDS[i - 1] ?? Number.NEGATIVE_INFINITY);
    }
    expect(EQ_MIN).toBe(-12);
    expect(EQ_MAX).toBe(12);
    expect(EQ_STEP).toBe(0.5);
    expect(EQ_BAND_SIGMA).toBe(0.42);
  });

  it('has 6 named presets with 10 in-range values each', () => {
    expect(EQ_PRESETS.map((preset) => preset.name)).toEqual([
      'Flat',
      'Bass Boost',
      'Vocal',
      'Classical',
      'Rock',
      'Pop',
    ]);
    for (const preset of EQ_PRESETS) {
      expect(preset.values).toHaveLength(BAND_COUNT);
      for (const value of preset.values) {
        expect(value).toBeGreaterThanOrEqual(EQ_MIN);
        expect(value).toBeLessThanOrEqual(EQ_MAX);
      }
    }
    // Flat is the identity curve.
    expect(EQ_PRESETS[0].values.every((value) => value === 0)).toBe(true);
  });
});

describe('preset name normalization', () => {
  it('maps legacy Chinese names to the current preset names', () => {
    const legacy: Array<[string, PresetName]> = [
      ['平坦', 'Flat'],
      ['低音增强', 'Bass Boost'],
      ['人声清晰', 'Vocal'],
      ['古典', 'Classical'],
      ['摇滚', 'Rock'],
      ['流行', 'Pop'],
    ];
    for (const [stored, expected] of legacy) {
      expect(normalizePreset(stored)).toBe(expected);
    }
    // "Custom" is persisted but is not a built-in preset.
    expect(normalizePreset('自定义')).toBe('Custom');
  });

  it('passes unknown names through and ignores non-strings', () => {
    expect(normalizePreset('Flat')).toBe('Flat');
    expect(normalizePreset('My Preset')).toBe('My Preset');
    expect(normalizePreset('')).toBe('');
    // The DB path only ever supplies strings; other types carry no identity.
    expect(normalizePreset(undefined)).toBe('');
    expect(normalizePreset(null)).toBe('');
    expect(normalizePreset(42)).toBe('');
  });
});

describe('sliderFrac', () => {
  it('maps the band range to 0..1 and accepts custom bounds', () => {
    expect(sliderFrac(EQ_MIN)).toBe(0);
    expect(sliderFrac(0)).toBe(0.5);
    expect(sliderFrac(EQ_MAX)).toBe(1);
    expect(sliderFrac(5, 0, 10)).toBe(0.5);
    // Unclamped, like the slider: callers clamp the value itself.
    expect(sliderFrac(-24)).toBe(-0.5);
  });
});

describe('response curve model', () => {
  it('places band i at octave i and overshoots by a half octave on each side', () => {
    for (let i = 0; i < BAND_COUNT; i += 1) {
      expect(eqOctaveAt((i + 0.5) / BAND_COUNT)).toBeCloseTo(i, 10);
    }
    expect(eqOctaveAt(0)).toBeCloseTo(-0.5, 10);
    expect(eqOctaveAt(1)).toBeCloseTo(9.5, 10);
  });

  it('is silent everywhere for zero gains', () => {
    const flat = EQ_BANDS.map(() => 0);
    for (let x = 0; x <= 1; x += 0.1) {
      expect(Math.abs(eqResponseDb(flat, eqOctaveAt(x)))).toBeLessThan(1e-9);
    }
  });

  it('peaks at a band and falls off with distance', () => {
    const gains = [0, 0, 0, 0, 0, 6, 0, 0, 0, 0];
    expect(eqResponseDb(gains, 5)).toBeCloseTo(6, 10);
    const near = eqResponseDb(gains, 6);
    expect(near).toBeGreaterThan(0);
    expect(near).toBeLessThan(6);
    expect(eqResponseDb(gains, 9)).toBeLessThan(near);
  });

  it('responds symmetrically in log-frequency', () => {
    const gains = [0, 0, 0, 0, 0, 0, 0, 4, 0, 0];
    expect(eqResponseDb(gains, 7.5)).toBeCloseTo(eqResponseDb(gains, 6.5), 10);
    // A bass preset lifts the low octaves and leaves the top flat.
    expect(eqResponseDb(EQ_PRESETS[1].values, 0)).toBeGreaterThan(5);
    expect(eqResponseDb(EQ_PRESETS[1].values, 9)).toBeCloseTo(0, 5);
  });
});
