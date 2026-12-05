// Cover-art loader: getCover(coverPath) crosses the bridge as a data URL.
// Caches results (including "no cover") and de-duplicates in-flight loads so a
// list of rows with the same album cannot fire N bridge calls.

export type CoverFetcher = (coverPath: string) => Promise<unknown>;

export class CoverLoader {
  private readonly fetchCover: CoverFetcher;
  private readonly cache = new Map<string, string | null>();
  private readonly pending = new Map<string, Promise<string | null>>();

  constructor(fetchCover: CoverFetcher) {
    this.fetchCover = fetchCover;
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
  }

  async load(coverPath: string | null | undefined): Promise<string | null> {
    if (coverPath === null || coverPath === undefined || coverPath === '') return null;
    const cached = this.cache.get(coverPath);
    if (cached !== undefined) return cached;

    const inFlight = this.pending.get(coverPath);
    if (inFlight !== undefined) return inFlight;

    const request = this.fetchCover(coverPath)
      .then((value) => {
        const url = typeof value === 'string' && value.startsWith('data:') ? value : null;
        this.cache.set(coverPath, url);
        return url;
      })
      .catch(() => {
        // A cover failure is not a playback failure: remember "no cover" so the
        // list does not retry on every re-render.
        this.cache.set(coverPath, null);
        return null;
      })
      .finally(() => {
        this.pending.delete(coverPath);
      });
    this.pending.set(coverPath, request);
    return request;
  }
}
