import { describe, it, expect, vi } from 'vitest';
import { fetchAndSaveLyrics, fetchAndSaveCover } from '@/features/metadata/metaPersistence';
import type { MetadataFetcher } from '@/features/metadata/metaPersistence';

// Each test supplies only the fetcher method it exercises; the production
// helpers call just that method, so the partial mock is the real seam.
const partialFetcher = (partial: object) => partial as unknown as MetadataFetcher;

describe('fetchAndSaveLyrics', () => {
  it('delegates to meta.fetchLyrics and passes the result through', async () => {
    const meta = { fetchLyrics: vi.fn(async () => ({ saved: true, content: '[00:01.00]hi' })) };
    const track = { id: 5, title: 'Sun', artist: 'A' };
    const r = await fetchAndSaveLyrics(track, partialFetcher(meta));
    expect(r).toEqual({ saved: true, content: '[00:01.00]hi' });
    expect(meta.fetchLyrics).toHaveBeenCalledWith(track);
  });

  it('no-ops with { saved: false } when no meta object is provided', async () => {
    expect(await fetchAndSaveLyrics({ id: 5, title: 'Sun' }, null)).toEqual({ saved: false });
    expect(await fetchAndSaveLyrics({ id: 5, title: 'Sun' }, undefined)).toEqual({ saved: false });
  });

  it('short-circuits without a track id', async () => {
    const meta = { fetchLyrics: vi.fn() };
    expect(await fetchAndSaveLyrics(null, partialFetcher(meta))).toEqual({ saved: false });
    expect(await fetchAndSaveLyrics({}, partialFetcher(meta))).toEqual({ saved: false });
    expect(meta.fetchLyrics).not.toHaveBeenCalled();
  });
});

describe('fetchAndSaveCover', () => {
  it('delegates to meta.fetchCover and passes the result through', async () => {
    const meta = { fetchCover: vi.fn(async () => ({ saved: true, coverPath: '/x.jpg' })) };
    const track = { id: 5, title: 'Sun', artist: 'A' };
    const r = await fetchAndSaveCover(track, partialFetcher(meta));
    expect(r).toEqual({ saved: true, coverPath: '/x.jpg' });
    expect(meta.fetchCover).toHaveBeenCalledWith(track);
  });

  it('no-ops with { saved: false } when no meta object is provided', async () => {
    expect(await fetchAndSaveCover({ id: 5, title: 'Sun' }, null)).toEqual({ saved: false });
  });

  it('short-circuits without a track id', async () => {
    const meta = { fetchCover: vi.fn() };
    expect(await fetchAndSaveCover(null, partialFetcher(meta))).toEqual({ saved: false });
    expect(meta.fetchCover).not.toHaveBeenCalled();
  });
});
