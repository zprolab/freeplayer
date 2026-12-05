import { useEffect, useState } from 'react';

import type { CoverLoader } from './loader';

/** Resolve a track's cover_path to a data URL (or null). Race-safe: a path
 *  change before the previous request settles cannot paint a stale cover. */
export function useCover(loader: CoverLoader, coverPath: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUrl(null);
    if (coverPath !== null && coverPath !== undefined && coverPath !== '') {
      void loader.load(coverPath).then((value) => {
        if (!cancelled) setUrl(value);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [loader, coverPath]);

  return url;
}
