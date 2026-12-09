import { useState, useEffect } from 'react';
import { getCachedCover, setCachedCover } from '@/features/lyrics/coverCache';
import { getBackbone } from '@/app/instance';

/** Track fields cover loading reads; exported for the CoverArt props type. */
export interface CoverArtTrack {
  id?: number;
  cover_path?: string | null;
}

/** Read `cover_path` off an untyped track row (the only field this hook uses). */
function coverPathOf(track: unknown): string | null {
  if (typeof track !== 'object' || track === null) return null;
  const coverPath = (track as { cover_path?: unknown }).cover_path;
  return typeof coverPath === 'string' && coverPath !== '' ? coverPath : null;
}

export function useCoverArt(track: unknown): string | null {
  const coverPath = coverPathOf(track);
  // Only the last *fetched* cover is state. The URL the screen shows is derived
  // from the path of the track it is currently rendering, so switching tracks
  // drops the previous artwork immediately instead of keeping it until the new
  // fetch resolves (or fails, which used to leave the old cover up for good).
  const [resolved, setResolved] = useState<{ path: string; url: string } | null>(null);

  useEffect(() => {
    let stale = false;
    // A cached cover needs no fetch; the derived value below already returns it.
    if (!coverPath || getCachedCover(coverPath)) return;
    getBackbone().client.invoke('getCover', coverPath)
      .then((url) => {
        if (!stale && typeof url === 'string' && url) {
          setCachedCover(coverPath, url);
          setResolved({ path: coverPath, url });
        }
      })
      // File-read errors must not surface as unhandled rejections; the stale
      // flag still blocks late resolutions from setting state.
      .catch(() => null);
    return () => { stale = true; };
  }, [coverPath]);

  if (!coverPath) return null;
  if (resolved !== null && resolved.path === coverPath) return resolved.url;
  return getCachedCover(coverPath);
}
