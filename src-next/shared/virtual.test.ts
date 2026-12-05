import { describe, expect, it } from 'vitest';

import { computeWindow } from '@next/shared/virtual';

describe('computeWindow', () => {
  const base = { scrollTop: 0, viewportHeight: 400, rowHeight: 40, count: 1000 };

  it('renders the visible rows plus overscan from the top', () => {
    const window = computeWindow({ ...base, overscan: 3 });
    expect(window.start).toBe(0);
    expect(window.end).toBe(Math.ceil(400 / 40) + 1 + 3);
    expect(window.offsetTop).toBe(0);
    expect(window.totalHeight).toBe(40000);
  });

  it('follows the scroll position and keeps the offset aligned to rows', () => {
    const window = computeWindow({ ...base, scrollTop: 4010, overscan: 2 });
    expect(window.start).toBe(100 - 2);
    expect(window.offsetTop).toBe(window.start * 40);
    expect(window.end).toBeGreaterThan(110);
  });

  it('clamps a scroll position past the end', () => {
    const window = computeWindow({ ...base, scrollTop: 999999 });
    expect(window.end).toBe(1000);
    expect(window.start).toBe(1000 - (Math.ceil(400 / 40) + 1) - 6);
  });

  it('handles empty lists and short lists', () => {
    expect(computeWindow({ ...base, count: 0 })).toEqual({ start: 0, end: 0, offsetTop: 0, totalHeight: 0 });
    const short = computeWindow({ ...base, count: 3, viewportHeight: 1000 });
    expect(short.start).toBe(0);
    expect(short.end).toBe(3);
    expect(short.totalHeight).toBe(120);
  });

  it('sanitizes invalid input instead of producing NaN windows', () => {
    expect(computeWindow({ scrollTop: Number.NaN, viewportHeight: -50, rowHeight: 0, count: 10 })).toMatchObject({
      start: 0,
      totalHeight: 10,
    });
  });
});
