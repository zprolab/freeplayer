import { useState, useEffect } from 'react';
import { getCachedCover, setCachedCover } from '@/features/lyrics/coverCache';
import * as client from '@/core/client';

export function useCoverArt(track: any): string | null {
  const [coverUrl, setCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    if (track && track.cover_path) {
      const cached = getCachedCover(track.cover_path);
      if (cached) {
        setCoverUrl(cached);
        return;
      }
      client.lyrics.getCover(track.cover_path)
        .then((url) => {
          if (!stale && typeof url === 'string' && url) {
            setCachedCover(track.cover_path, url);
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
