import { pickBestMatch, type TrackLike } from '@/plugins/builtin/shared/match';

const COOLDOWN_MS = 5000;
let cooldownUntil = 0;
let lastRequestAt = 0;

/** One HTTP reply as the bridge's http methods hand it to plugins. */
interface JsonResponse {
  ok?: unknown;
  status?: number;
  body?: unknown;
  retryAfter?: unknown;
}

/** One iTunes search hit. The JSON is untrusted remote data. */
interface ItunesSearchResult {
  trackName?: unknown;
  artistName?: unknown;
  artworkUrl100?: unknown;
}

interface Base64Response {
  ok?: unknown;
  base64?: unknown;
}

interface ItunesApi {
  http: { getJson(url: string): Promise<unknown>; getBase64(url: string): Promise<unknown> };
  pluginSettings: { get(key: string): Promise<unknown> };
}

export function activate(api: ItunesApi) {
  return {
    async fetchCover(track: TrackLike): Promise<string | null> {
      if (Date.now() < cooldownUntil) return null;
      const minInterval = 3000;
      const wait = minInterval - (Date.now() - lastRequestAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastRequestAt = Date.now();

      const term = [track.title, track.artist && track.artist !== 'Unknown Artist' ? track.artist : ''].filter(Boolean).join(' ');
      const p = new URLSearchParams({ term, media: 'music', entity: 'song', limit: '10' });
      let res = await api.http.getJson(`https://itunes.apple.com/search?${p.toString()}`) as JsonResponse | null;
      if (!res) {
        await new Promise((r) => setTimeout(r, 500));
        res = await api.http.getJson(`https://itunes.apple.com/search?${p.toString()}`) as JsonResponse | null;
      }
      if (!res) return null;
      if (res.status === 403 || res.status === 429) { cooldownUntil = Date.now() + retryAfter(res); return null; }
      if (!res.ok) return null;
      const rawResults = (res.body as { results?: ItunesSearchResult[] }).results || [];
      const results = rawResults.map((r) => ({
        title: r.trackName, artist: r.artistName, artworkUrl: r.artworkUrl100,
      }));
      const minScore = ((await api.pluginSettings.get('minMatchScore')) as number) ?? 0.8;
      const best = pickBestMatch(results, track, { titleMin: minScore });
      if (!best) return null;
      const large = (best.artworkUrl as string).replace(/\d+x\d+/, '600x600');
      const img = (await api.http.getBase64(large)) as Base64Response | null;
      if (!img || !img.ok || !img.base64) return null;
      return img.base64 as string;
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
