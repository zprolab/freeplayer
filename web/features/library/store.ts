// Library data logic — the non-React half of the library feature.
//
// Same split as the playback engine: the module that owns fetching and
// ordering knows nothing about React, and the hook on top of it is a thin
// adapter. What lives here is the part that was previously spread across
// src/App.jsx (a client-side reimplementation of the database's sort) and
// useLibrary (a fetch whose ordering rules are the host's, not the caller's).
//
// Keeping the two orderings side by side is the point: the library view asks
// the host to sort, while the playlist view cannot (getPlaylistTracks takes no
// sort parameters and returns playlist position) and must reimplement it. When
// those two drift, the same list appears in two different orders depending on
// which screen you opened — so they are documented together here.

import * as client from '@/core/client';

/**
 * Sort keys the host accepts for the library query.
 *
 * This must stay identical to `Database.getAllTracks`'s `allowed` list: a key
 * missing here is silently rewritten to `title` while the table header still
 * shows the requested column (the "Added" column used to open sorted by title).
 * `genre` was here but the host does not accept it; `imported_at` was not.
 *
 * Exported so `libraryStore.test.js` can diff it against the Swift source and
 * fail when the two drift again.
 */
export const SORTABLE_KEYS = Object.freeze(['title', 'artist', 'album', 'duration', 'imported_at', 'year']);
const HOST_SORTABLE = new Set(SORTABLE_KEYS);

/**
 * Load tracks for the library view.
 *
 * The host performs search and sort, so this passes them through rather than
 * filtering locally — a local pass would disagree with the host on
 * case-folding and on numeric vs text comparison for year/duration.
 *
 * Returns an array; a host that answers with something else yields an empty
 * list rather than a crash downstream (`data.map` on undefined was reachable
 * through a rejected bridge call that had been caught one level up).
 */
export interface FetchTracksOptions {
  search?: string;
  sortBy?: string;
  sortDir?: string;
}

/**
 * One untyped track row as it comes back from the bridge. The columns are the
 * `tracks` table (`SELECT *`), but this module only ever treats them as
 * indexable data (the host owns their types), so `unknown` values are the
 * honest shape here — callers that need a column compare it numerically or as
 * text, exactly like the database does.
 */
export type TrackRow = Record<string, unknown>;

export async function fetchTracks({ search = '', sortBy = 'title', sortDir = 'ASC' }: FetchTracksOptions = {}): Promise<TrackRow[]> {
  const sort = HOST_SORTABLE.has(sortBy) ? sortBy : 'title';
  const dir = sortDir === 'DESC' ? 'DESC' : 'ASC';
  const data = await client.library.tracks({ search, sortBy: sort, sortDir: dir });
  return Array.isArray(data) ? (data as TrackRow[]) : [];
}

function trackValue(row: object, key: string): unknown {
  return (row as Record<string, unknown>)[key];
}

/**
 * Compare two tracks the way the database would, for views the host cannot sort.
 *
 * Mirrors the host's semantics deliberately: text keys compare
 * case-insensitively, duration and year compare numerically (with a missing
 * value reading as 0 rather than NaN, which would make `sort` behave
 * inconsistently depending on array length).
 *
 * Any object is accepted: the comparator only reads the requested column, so
 * both bridge rows (`TrackRow`) and validated `Track` models can be sorted
 * without a cast at the call site.
 */
export function compareTracks(a: object, b: object, sortBy: string, sortDir: string): number {
  const sign = sortDir === 'ASC' ? 1 : -1;
  let cmp: number;
  if (sortBy === 'duration' || sortBy === 'year') {
    cmp = (Number(trackValue(a, sortBy)) || 0) - (Number(trackValue(b, sortBy)) || 0);
  } else {
    const av = String(trackValue(a, sortBy) ?? '').toLowerCase();
    const bv = String(trackValue(b, sortBy) ?? '').toLowerCase();
    cmp = av < bv ? -1 : av > bv ? 1 : 0;
  }
  return cmp * sign;
}

/** Sort a copy (never mutates the caller's array — Redux state is frozen). */
export function sortTracks<T extends object>(tracks: readonly T[], sortBy: string, sortDir: string): T[] {
  return tracks.slice().sort((a, b) => compareTracks(a, b, sortBy, sortDir));
}
