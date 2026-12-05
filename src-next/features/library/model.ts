// Library filtering/sorting. Pure so search and column sorting are testable and
// cannot silently disagree with what the list renders.

import type { Track } from '@next/contract/models';

export type SortKey = 'title' | 'artist' | 'album' | 'duration' | 'imported_at';
export type SortDirection = 'asc' | 'desc';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function sortValue(track: Track, key: SortKey): string | number {
  switch (key) {
    case 'title':
      return track.title;
    case 'artist':
      return track.artist;
    case 'album':
      return track.album;
    case 'duration':
      return track.duration;
    case 'imported_at':
      return track.imported_at;
    default: {
      const exhaustive: never = key;
      return exhaustive;
    }
  }
}

export function filterTracks(tracks: readonly Track[], query: string): Track[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '') return [...tracks];
  return tracks.filter((track) =>
    [track.title, track.artist, track.album].some((field) => field.toLocaleLowerCase().includes(needle)),
  );
}

export function sortTracks(tracks: readonly Track[], key: SortKey, direction: SortDirection): Track[] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...tracks].sort((left, right) => {
    const a = sortValue(left, key);
    const b = sortValue(right, key);
    if (typeof a === 'number' && typeof b === 'number') {
      return (a - b) * factor;
    }
    return collator.compare(String(a), String(b)) * factor;
  });
}

export function displayedTracks(tracks: readonly Track[], query: string, key: SortKey, direction: SortDirection): Track[] {
  return sortTracks(filterTracks(tracks, query), key, direction);
}
