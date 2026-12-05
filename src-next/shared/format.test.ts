import { describe, expect, it } from 'vitest';

import { formatCount, formatTime } from '@next/shared/format';

describe('format', () => {
  it('formats time as m:ss and clamps invalid input', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(5.9)).toBe('0:05');
    expect(formatTime(65)).toBe('1:05');
    expect(formatTime(600)).toBe('10:00');
    expect(formatTime(-3)).toBe('0:00');
    expect(formatTime(Number.NaN)).toBe('0:00');
  });

  it('pluralizes counts and tolerates invalid input', () => {
    expect(formatCount(0, 'track')).toBe('0 tracks');
    expect(formatCount(1, 'track')).toBe('1 track');
    expect(formatCount(2, 'track')).toBe('2 tracks');
    expect(formatCount(Number.NaN, 'track')).toBe('0 tracks');
  });
});
