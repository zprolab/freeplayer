import { describe, expect, it, vi } from 'vitest';

import { CoverLoader } from '@next/features/cover/loader';

describe('CoverLoader', () => {
  it('returns data URLs and caches them', async () => {
    const fetchCover = vi.fn(async () => 'data:image/jpeg;base64,abc');
    const loader = new CoverLoader(fetchCover);
    expect(await loader.load('a.jpg')).toBe('data:image/jpeg;base64,abc');
    expect(await loader.load('a.jpg')).toBe('data:image/jpeg;base64,abc');
    expect(fetchCover).toHaveBeenCalledTimes(1);
  });

  it('de-duplicates concurrent loads of the same path', async () => {
    let resolve: (value: unknown) => void = () => {};
    const pending = new Promise((r) => { resolve = r; });
    const fetchCover = vi.fn(() => pending);
    const loader = new CoverLoader(fetchCover);
    const first = loader.load('a.jpg');
    const second = loader.load('a.jpg');
    resolve('data:image/png;base64,x');
    expect(await first).toBe('data:image/png;base64,x');
    expect(await second).toBe('data:image/png;base64,x');
    expect(fetchCover).toHaveBeenCalledTimes(1);
  });

  it('treats empty paths, non-data replies and failures as no cover', async () => {
    const fetchCover = vi.fn(async (path: string) => {
      if (path === 'bad') throw new Error('decode failed');
      if (path === 'weird') return { url: 'nope' };
      return 'media://cover';
    });
    const loader = new CoverLoader(fetchCover);
    expect(await loader.load(null)).toBeNull();
    expect(await loader.load('')).toBeNull();
    expect(await loader.load('weird')).toBeNull();
    expect(await loader.load('bad')).toBeNull();
    expect(fetchCover).toHaveBeenCalledTimes(2);
  });

  it('clears the cache', async () => {
    const fetchCover = vi.fn(async () => 'data:image/jpeg;base64,abc');
    const loader = new CoverLoader(fetchCover);
    await loader.load('a.jpg');
    loader.clear();
    await loader.load('a.jpg');
    expect(fetchCover).toHaveBeenCalledTimes(2);
  });
});
