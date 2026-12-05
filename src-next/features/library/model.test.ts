import { describe, expect, it } from 'vitest';

import type { Track } from '@next/contract/models';
import { displayedTracks, filterTracks, sortTracks } from '@next/features/library/model';
import { makeTrack } from '@next/domain/playback/test-doubles';

function track(id: number, fields: Partial<Track>): Track {
  return makeTrack({ id, ...fields });
}

const tracks = [
  track(1, { title: 'Beta', artist: 'Zed', album: 'Two', duration: 200, imported_at: '2026-01-02' }),
  track(2, { title: 'alpha', artist: 'Amy', album: 'One', duration: 100, imported_at: '2026-01-03' }),
  track(3, { title: 'Gamma', artist: 'amy', album: 'Three', duration: 300, imported_at: '2026-01-01' }),
];

describe('library model', () => {
  it('filters case-insensitively across title/artist/album', () => {
    expect(filterTracks(tracks, 'BETA').map((t) => t.id)).toEqual([1]);
    expect(filterTracks(tracks, 'amy').map((t) => t.id)).toEqual([2, 3]);
    expect(filterTracks(tracks, '  ').map((t) => t.id)).toEqual([1, 2, 3]);
    expect(filterTracks(tracks, 'nothing')).toEqual([]);
  });

  it('sorts by text with the collator and by numbers', () => {
    expect(sortTracks(tracks, 'title', 'asc').map((t) => t.id)).toEqual([2, 1, 3]);
    expect(sortTracks(tracks, 'title', 'desc').map((t) => t.id)).toEqual([3, 1, 2]);
    expect(sortTracks(tracks, 'duration', 'asc').map((t) => t.id)).toEqual([2, 1, 3]);
  });

  it('sorts dates by their stored string order', () => {
    expect(sortTracks(tracks, 'imported_at', 'asc').map((t) => t.id)).toEqual([3, 1, 2]);
    expect(sortTracks(tracks, 'imported_at', 'desc').map((t) => t.id)).toEqual([2, 1, 3]);
  });

  it('does not mutate the input array', () => {
    const input = [...tracks];
    sortTracks(input, 'title', 'asc');
    expect(input.map((t) => t.id)).toEqual([1, 2, 3]);
  });

  it('composes filter then sort', () => {
    expect(displayedTracks(tracks, 'amy', 'title', 'asc').map((t) => t.id)).toEqual([2, 3]);
  });
});
