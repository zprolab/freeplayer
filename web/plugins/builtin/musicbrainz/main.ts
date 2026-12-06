import { pickBestMatch, type TrackLike } from '@/plugins/builtin/shared/match';

const COOLDOWN_MS = 5000;
const PACING_MS = 1000; // MusicBrainz hard limit: 1 req/s
const INC_PARAMS = 'inc=releases+release-groups+artist-credits';
const MBID_CACHE_MAX = 500;
let cooldownUntil = 0;
let lastRequestAt = 0;

/** What MusicBrainz searches give us here. The WS/2 JSON is untrusted data,
 *  so only the fields the plugin reads are typed and the rest stays unknown. */
interface MbArtistCredit {
  name?: unknown;
}

interface MbTrack {
  id?: unknown;
  number?: unknown;
}

interface MbReleaseGroup {
  id?: unknown;
  'first-release-date'?: unknown;
  tags?: Array<{ name?: unknown; count?: unknown }>;
}

interface MbRelease {
  title?: unknown;
  'release-group'?: MbReleaseGroup;
  media?: Array<{ track?: MbTrack[] }>;
}

interface MbRecording {
  id?: unknown;
  title?: unknown;
  'artist-credit'?: MbArtistCredit[];
  releases?: MbRelease[];
}

/** One HTTP reply as the bridge's `httpGetJson` hands it to plugins. */
interface JsonResponse {
  ok?: unknown;
  status?: number;
  body?: unknown;
}

/** One HTTP reply as `httpGetBase64` hands it to plugins. */
interface Base64Response {
  ok?: unknown;
  base64?: unknown;
}

interface CoverImage {
  front?: unknown;
  thumbnails?: Record<string, string>;
}

interface MusicBrainzApi {
  pluginSettings: { get(key: string): Promise<unknown> };
  http: { getJson(url: string): Promise<unknown>; getBase64(url: string): Promise<unknown> };
}

interface MbidCacheEntry {
  recId?: unknown;
  rgId?: unknown;
}

const mbidCache = new Map<string, MbidCacheEntry>();

// Bounded cache: cap at MBID_CACHE_MAX entries, evicting oldest (Map
// insertion order — delete + re-set moves an entry to the newest slot).
function cacheMbid(id: string | number, value: MbidCacheEntry): void {
  const key = String(id);
  if (mbidCache.has(key)) mbidCache.delete(key);
  mbidCache.set(key, value);
  while (mbidCache.size > MBID_CACHE_MAX) {
    mbidCache.delete(mbidCache.keys().next().value!);
  }
}

export function activate(api: MusicBrainzApi) {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function pace(): Promise<void> {
    if (Date.now() < cooldownUntil) throw new Error('cooldown');
    const wait = PACING_MS - (Date.now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function getJson(url: string): Promise<JsonResponse> {
    // token via header needs api.http support; the bridge httpGetJson has no
    // headers param, so the token is appended as a query param when set (MB
    // accepts ?access_token= for OAuth access tokens) — otherwise the official
    // endpoint needs no auth. Self-hosted Basic-auth setups are out of scope
    // for v1 (see manifest notice).
    const token = await api.pluginSettings.get('apiToken');
    const sep = url.includes('?') ? '&' : '?';
    const full = token ? `${url}${sep}access_token=${encodeURIComponent(token as string)}` : url;
    return api.http.getJson(full) as Promise<JsonResponse>;
  }

  async function searchRecording(track: TrackLike): Promise<MbRecording | null> {
    await pace();
    const artist = track.artist && track.artist !== 'Unknown Artist' ? track.artist : null;
    const query = artist
      ? `recording:${track.title} AND artist:${artist}`
      : `recording:${track.title}`;
    const endpoint = ((await api.pluginSettings.get('apiEndpoint')) as string) || 'https://musicbrainz.org/ws/2';
    const base = `${endpoint}/recording?query=${encodeURIComponent(query)}&fmt=json&limit=10`;
    let res = await getJson(`${base}&${INC_PARAMS}`);
    // inc requires a specific MB WS version; older instances may 400 on it —
    // degrade to a plain search (no release-group data) once.
    if (res && res.status === 400) res = await getJson(base);
    if (res && res.status === 429) { cooldownUntil = Date.now() + COOLDOWN_MS; throw new Error('rate limited'); }
    if (!res || !res.ok || !res.body) return null;
    const body = res.body as Record<string, unknown>;
    if (!Array.isArray(body.recordings)) return null;
    const minScore = ((await api.pluginSettings.get('minMatchScore')) as number) ?? 0.8;
    const candidates = (body.recordings as MbRecording[]).map((r) => ({
      title: r.title, artist: (r['artist-credit'] || []).map((c) => c.name).join(' '),
      raw: r,
    }));
    return pickBestMatch(candidates, track, { titleMin: minScore })?.raw || null;
  }

  function coverFrom(body: unknown): string | null {
    if (!body) return null;
    const images = ((body as { images?: unknown }).images || []) as CoverImage[];
    const front = images.find((i) => i.front) || images[0];
    if (!front || !front.thumbnails?.['500']) return null;
    return front.thumbnails['500'] as string;
  }

  return {
    async fetchMetadata(track: TrackLike): Promise<Record<string, unknown> | null> {
      try {
        const rec = await searchRecording(track);
        if (!rec) return null;
        if (track.id != null) {
          cacheMbid(track.id as string | number, { recId: rec.id, rgId: rec.releases?.[0]?.['release-group']?.id });
        }
        const fields: Record<string, unknown> = { title: rec.title };
        const artistCredit = rec['artist-credit'] || [];
        // join(' / ') preserves multi-artist names — join('') would merge
        // them into one unparseable string ("A B" + "C" -> "ABC").
        if (artistCredit.length) fields.artist = artistCredit.map((c) => c.name).join(' / ');
        const firstRelease = rec.releases?.[0];
        const rg = firstRelease?.['release-group'];
        if (rg) {
          const releaseDate = rg['first-release-date'] as string | undefined;
          if (releaseDate) {
            const y = parseInt(releaseDate.slice(0, 4), 10);
            if (Number.isInteger(y)) fields.year = y;
          }
          const tags = rg.tags || [];
          if (tags.length) fields.genre = [...tags].sort((a, b) => (b.count as number) - (a.count as number))[0]!.name;
        }
        if (firstRelease?.title) fields.album = firstRelease.title;
        const media = firstRelease?.media?.[0];
        if (media?.track) {
          const t = media.track.find((x) => x.id === rec.id)
            || media.track[0];
          if (t && t.number) fields.track_number = String(t.number);
        }
        return fields;
      } catch {
        return null;
      }
    },

    async fetchCover(track: TrackLike): Promise<string | null> {
      try {
        const cached = track.id != null ? mbidCache.get(String(track.id)) : null;
        let rgId = cached?.rgId;
        let recId = cached?.recId;
        let rec: MbRecording | null = null;
        if (!rgId) {
          rec = await searchRecording(track);
          if (!rec || !rec.id) return null;
          recId = rec.id;
          rgId = rec.releases?.[0]?.['release-group']?.id;
        }
        if (rgId) {
          // Cover Art Archive needs no auth — bypass getJson so the user's
          // access_token never leaks to a third-party host.
          const res = (await api.http.getJson(`https://coverartarchive.org/release-group/${String(rgId)}`)) as JsonResponse;
          const thumb = coverFrom(res?.body);
          if (thumb) {
            await pace();
            const img = (await api.http.getBase64(thumb)) as Base64Response | null;
            if (img && img.ok && img.base64) return img.base64 as string;
          }
        }
        // fallback: release-level art
        if (recId) {
          const res = (await api.http.getJson(`https://coverartarchive.org/release/${String(recId)}`)) as JsonResponse;
          const thumb = coverFrom(res?.body);
          if (thumb) {
            await pace();
            const img = (await api.http.getBase64(thumb)) as Base64Response | null;
            if (img && img.ok && img.base64) return img.base64 as string;
          }
        }
        return null;
      } catch {
        return null;
      }
    },
  };
}

export default { activate };
