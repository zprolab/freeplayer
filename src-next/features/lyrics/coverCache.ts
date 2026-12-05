// Simple LRU cache for cover art base64 data URLs.
//
// Two bounds, because a count alone is not a memory bound: 50 full-size base64
// data URLs can reach tens of MB and stay resident. The cache now tracks its
// total payload size and evicts least-recently-used entries until both the entry
// count and the byte budget hold. A single cover larger than the entire budget
// is never cached (it would immediately evict everything else) and drops any
// older copy under the same key.
const MAX_SIZE = 50;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;

const cache = new Map<string, string>();
let totalBytes = 0;

// Base64 data URLs are ASCII, so the string length is their byte size (and it
// is already exactly what the DOM holds — no decode needed).
function byteSize(dataUrl: unknown): number {
  return typeof dataUrl === 'string' ? dataUrl.length : 0;
}

export function getCachedCover(coverPath?: string | null): string | null {
  if (!coverPath) return null;
  const entry = cache.get(coverPath);
  if (entry !== undefined) {
    // Move to end (most recently used)
    cache.delete(coverPath);
    cache.set(coverPath, entry);
    return entry;
  }
  return null;
}

/**
 * Drop one path's cached data URL.
 *
 * Covers are written to a stable path (`cover-<id>.jpg`), so a replacement at
 * the same path is invisible to a path-only cache. Callers that just wrote a
 * new cover must invalidate the old entry or the UI keeps showing the previous
 * image until LRU eviction or a restart.
 */
export function invalidateCachedCover(coverPath?: string | null): void {
  if (!coverPath) return;
  const entry = cache.get(coverPath);
  if (!entry) return;
  totalBytes -= byteSize(entry);
  cache.delete(coverPath);
}

export function setCachedCover(coverPath?: string | null, dataUrl?: string | null): void {
  if (!coverPath || !dataUrl) return;
  const bytes = byteSize(dataUrl);

  // Never retain a single entry bigger than the whole budget. An older, smaller
  // copy for the same key must not survive as a stale cover either.
  if (bytes > MAX_ENTRY_BYTES || bytes > MAX_TOTAL_BYTES) {
    if (cache.has(coverPath)) {
      totalBytes -= byteSize(cache.get(coverPath));
      cache.delete(coverPath);
    }
    return;
  }

  if (cache.has(coverPath)) {
    totalBytes -= byteSize(cache.get(coverPath));
    cache.delete(coverPath);
  }

  // Evict least-recently-used entries until the new one fits both bounds.
  while (cache.size >= MAX_SIZE || totalBytes + bytes > MAX_TOTAL_BYTES) {
    const firstKey = cache.keys().next().value;
    if (firstKey === undefined) break;
    totalBytes -= byteSize(cache.get(firstKey));
    cache.delete(firstKey);
  }

  cache.set(coverPath, dataUrl);
  totalBytes += bytes;
}
