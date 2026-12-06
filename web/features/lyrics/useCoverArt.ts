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
  const [coverUrl, setCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    const coverPath = coverPathOf(track);
    if (coverPath) {
      const cached = getCachedCover(coverPath);
      if (cached) {
        setCoverUrl(cached);
        return;
      }
      getBackbone().client.invoke('getCover', coverPath)
        .then((url) => {
          if (!stale && typeof url === 'string' && url) {
            setCachedCover(coverPath, url);
            setCoverUrl(url);
          }
        })
        // File-read errors must not surface as unhandled rejections; the
        // stale flag still blocks late resolutions from setting state.
        .catch(() => null);
    } else {
      setCoverUrl(null);
    }
    return () => { stale = true; };
  }, [track]);

  return coverUrl;
}
