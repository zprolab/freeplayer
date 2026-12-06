import { pickBestMatch, type TrackLike } from '@/plugins/builtin/shared/match';

const COOLDOWN_MS = 5000;
let cooldownUntil = 0;
let lastRequestAt = 0;

/** One HTTP reply as the bridge's `httpGetJson` hands it to plugins. */
interface JsonResponse {
  ok?: unknown;
  status?: number;
  body?: unknown;
  retryAfter?: unknown;
}

/** One LRCLIB search hit. The JSON is untrusted remote data. */
interface LrcSearchResult {
  track_name?: unknown;
  artist_name?: unknown;
  syncedLyrics?: unknown;
}

interface LrclibApi {
  http: { getJson(url: string): Promise<unknown> };
  pluginSettings: { get(key: string): Promise<unknown> };
}

async function pace(minInterval: number): Promise<void> {
  const wait = minInterval - (Date.now() - lastRequestAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

// Cooldown is checked before EVERY request in a batch (the /api/get call and
// the search fallback), not only the first — a 429 on the first request of a
// batch must suppress the rest.
async function getJson(api: LrclibApi, url: string, minInterval: number): Promise<JsonResponse | null> {
  if (Date.now() < cooldownUntil) return null;
  await pace(minInterval);
  const res = await api.http.getJson(url) as JsonResponse | null;
  if (res && res.status === 429) {
    cooldownUntil = Date.now() + retryAfter(res);
    return null;
  }
  return res;
}

export function activate(api: LrclibApi) {
  return {
    async fetchLyrics(track: TrackLike): Promise<string | null> {
      if (Date.now() < cooldownUntil) return null;
      const minInterval = ((await api.pluginSettings.get('requestIntervalMs')) as number) ?? 1200;

      const artistKnown = track.artist && track.artist !== 'Unknown Artist';
      if (artistKnown) {
        const params = new URLSearchParams();
        params.set('artist_name', track.artist as string);
        if (track.title) params.set('track_name', track.title as string);
        if (track.album && track.album !== 'Unknown Album') params.set('album_name', track.album as string);
        if (track.duration) params.set('duration', String(Math.round(track.duration as number)));
        const res = await getJson(api, `https://lrclib.net/api/get?${params.toString()}`, minInterval);
        if (!res) return null;
        const body = res.body as { syncedLyrics?: unknown } | null | undefined;
        if (res.ok && body && typeof body.syncedLyrics === 'string' && body.syncedLyrics.trim()) {
          return body.syncedLyrics;
        }
      }
      const q = [track.title, artistKnown ? track.artist : ''].filter(Boolean).join(' ');
      const searchRes = await getJson(api, `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, minInterval);
      if (!searchRes) return null;
      if (!searchRes.ok || !Array.isArray(searchRes.body) || !searchRes.body.length) return null;
      const minScore = ((await api.pluginSettings.get('minMatchScore')) as number) ?? 0.8;
      const best = pickBestMatch(
        (searchRes.body as LrcSearchResult[]).map((c) => ({ title: c.track_name, artist: c.artist_name, raw: c })),
        track,
        { titleMin: minScore }
      );
      if (!best) return null;
      const lrc = best.raw.syncedLyrics;
      return lrc && (lrc as string).trim() ? lrc as string : null;
    },
  };
}

// Retry-After is an attacker-controlled header: clamp to a sane window so a
// malicious response cannot set the cooldown years into the future (or a
// negative value that disables throttling entirely).
function retryAfter(res: unknown): number {
  const value = res ? (res as { retryAfter?: unknown }).retryAfter : undefined;
  const secs = value ? parseInt(value as string, 10) : NaN;
  if (!Number.isFinite(secs)) return COOLDOWN_MS / 1000 * 1000;
  return Math.min(Math.max(secs, 1), 3600) * 1000;
}
