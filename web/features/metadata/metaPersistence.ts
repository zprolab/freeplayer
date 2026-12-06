// Thin persistence facade: fetch + persist for one track. Delegates to the
// plugin metadata registry (meta = { fetchLyrics, fetchCover }) injected by
// the caller — used by the explicit Now Playing buttons, the Settings batch
// backfill and the auto-fetch hook, so all paths behave identically. Without
// a meta object (plugin runtime not ready) they no-op with { saved: false }.

/**
 * The result shape metadata providers return. Only `saved` is guaranteed;
 * `reason`/`coverPath`/`updated`/`content` are the fields the callers read,
 * and providers may add more (indexed as `unknown`).
 */
export interface MetaFetchResult {
  saved: boolean;
  reason?: string | null;
  content?: unknown;
  coverPath?: string | null;
  updated?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The track fields this facade and the auto-fetch hook read. Bridge rows carry
 *  the full `Track`; the structural subset keeps partially-loaded test/plugin
 *  objects accepted without widening to `any`. */
export interface MetaTrack {
  id?: number;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  cover_path?: string | null;
  [key: string]: unknown;
}

/** The provider operations the metadata persistence facade depends on. */
export interface MetadataFetcher {
  fetchLyrics: (track: MetaTrack) => Promise<MetaFetchResult>;
  fetchCover: (track: MetaTrack) => Promise<MetaFetchResult>;
}

export async function fetchAndSaveLyrics(
  track: MetaTrack | null | undefined,
  meta: MetadataFetcher | null | undefined,
): Promise<MetaFetchResult> {
  if (!track?.id) return { saved: false };
  return meta ? meta.fetchLyrics(track) : { saved: false };
}

export async function fetchAndSaveCover(
  track: MetaTrack | null | undefined,
  meta: MetadataFetcher | null | undefined,
): Promise<MetaFetchResult> {
  if (!track?.id) return { saved: false };
  return meta ? meta.fetchCover(track) : { saved: false };
}
