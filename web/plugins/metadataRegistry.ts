import { projectPlayerTrack } from '@/plugins/api';

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const METADATA_FIELDS = ['title', 'artist', 'album', 'genre', 'year', 'track_number'];
const DEFAULTS = { lyrics: 'lrclib-lyrics', cover: 'itunes-cover', metadata: 'musicbrainz-meta' };
// Hook outputs are attacker-controlled (remote APIs): bound them so a
// plugin cannot push arbitrarily large payloads into the host.
const MAX_COVER_B64_CHARS = 6700000; // ~5 MB of binary
const MAX_LYRICS_CHARS = 512 * 1024;

/** A track row as the metadata registry reads it. The host hands over the
 *  full row; providers only ever see the projected public metadata. */
export interface MetadataTrack {
  id?: number;
  title?: unknown;
  artist?: unknown;
  album?: unknown;
  genre?: unknown;
  year?: unknown;
  track_number?: unknown;
  [field: string]: unknown;
}

/** The provider-facing view of a plugin record (registry records are
 *  structurally assignable). */
export interface MetadataProviderRecord {
  id: string;
  status?: string;
  perms?: { granted?: unknown } | null;
  manifest?: { provides?: Record<string, unknown> | null } | null;
  [field: string]: unknown;
}

/** The subset of the plugin registry the metadata pipeline drives. `getPlugin`
 *  and `logOp` are optional so lightweight test doubles stay usable; the real
 *  registry always provides them. */
export interface MetadataRegistryBackend {
  getPlugins(): MetadataProviderRecord[];
  getPlugin?(id: string): { perms?: { granted?: unknown } | null } | null | undefined;
  invokeHook(id: string, name: string, payload: unknown): Promise<unknown>;
  logOp?(pluginId: string, op: string, detail: unknown, ok?: boolean): void;
}

export interface MetadataRegistryDeps {
  registry: MetadataRegistryBackend;
  getSetting: (key: string) => Promise<unknown>;
  saveLyrics: (track: number, content: string) => Promise<unknown>;
  saveCover: (track: number, base64: string) => Promise<unknown>;
  updateTrack: (track: number, fields: Record<string, unknown>) => Promise<unknown>;
}

export interface LyricsFetchResult {
  saved: boolean;
  content?: string;
  reason?: string;
  [field: string]: unknown;
}

export interface CoverFetchResult {
  saved: boolean;
  coverPath?: string | null;
  base64?: string;
  reason?: string;
  [field: string]: unknown;
}

export interface MetadataFetchResult {
  saved: boolean;
  updated?: Record<string, unknown>;
  reason?: string;
  [field: string]: unknown;
}

export interface MetadataRegistry {
  getBackend(kind: string): Promise<string>;
  getProviders(kind: string): string[];
  fetchLyrics(track: MetadataTrack): Promise<LyricsFetchResult>;
  fetchCover(track: MetadataTrack): Promise<CoverFetchResult>;
  fetchMetadata(track: MetadataTrack): Promise<MetadataFetchResult>;
}

/** `res && res.success === false`: a native writer reports failure with
 *  `success: false`; anything else (including a missing result) counts as ok. */
function saveFailed(result: unknown): boolean {
  return !!(result && (result as { success?: unknown }).success === false);
}

/** `res && res.coverPath`: pass the native cover path through untouched when
 *  the writer returned anything truthy. The native writer returns a path string
 *  (or nothing), which the callers store back on the track row. */
function coverPathOf(result: unknown): string | null | undefined {
  return (result ? (result as { coverPath?: string | null }).coverPath : result) as string | null | undefined;
}

export function createMetadataRegistry(deps: MetadataRegistryDeps): MetadataRegistry {
  const { registry, getSetting, saveLyrics, saveCover, updateTrack } = deps;

  function getProviders(kind: string): string[] {
    return registry.getPlugins()
      .filter((p) => p.status === 'enabled' || p.status === 'active')
      .filter((p) => p.manifest && p.manifest.provides && p.manifest.provides[kind])
      .map((p) => p.id);
  }

  async function backendFor(kind: string): Promise<string> {
    const key = kind === 'lyrics' ? 'meta.lyricsBackend' : kind === 'metadata' ? 'meta.metadataBackend' : 'meta.coverBackend';
    const saved = await getSetting(key);
    return (saved as string) || (DEFAULTS as Record<string, string>)[kind]!;
  }

  function validLyrics(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length > 0;
  }

  function validBase64(v: unknown): v is string {
    return typeof v === 'string' && v.length > 16 && BASE64_RE.test(v);
  }

  // The host persists hook results on the backend's behalf — that write must
  // be covered by the user-granted metadata:write permission, matching what
  // the permission dialog showed. Backends without the grant cannot save.
  function canWrite(backend: string): boolean {
    const p = registry.getPlugin!(backend);
    const granted = p && p.perms ? p.perms.granted : undefined;
    return !!(p && Array.isArray(granted) && granted.includes('metadata:write'));
  }

  // Provider hooks only need the public track metadata; file paths and other
  // host internals must not cross the hook boundary (the same whitelist is
  // enforced for api.player.getTrack).
  function hookTrack(track: MetadataTrack): unknown {
    return projectPlayerTrack(track) ?? track;
  }

  async function fetchLyrics(track: MetadataTrack): Promise<LyricsFetchResult> {
    const backend = await backendFor('lyrics');
    if (!getProviders('lyrics').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let content: unknown;
    try {
      content = await registry.invokeHook(backend, 'fetchLyrics', hookTrack(track));
    } catch {
      registry.logOp!(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (typeof content === 'string' && content.length > MAX_LYRICS_CHARS) {
      registry.logOp!(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'too-large' };
    }
    if (!validLyrics(content)) {
      registry.logOp!(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'not-found' };
    }
    if (!canWrite(backend)) {
      registry.logOp!(backend, 'saveLyrics', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    registry.logOp!(backend, 'fetchLyrics', track.id, true);
    const res = await saveLyrics(track.id as number, content);
    const ok = !saveFailed(res);
    registry.logOp!(backend, 'saveLyrics', track.id, ok);
    return { saved: ok, content };
  }

  async function fetchCover(track: MetadataTrack): Promise<CoverFetchResult> {
    const backend = await backendFor('cover');
    if (!getProviders('cover').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let base64: unknown;
    try {
      base64 = await registry.invokeHook(backend, 'fetchCover', hookTrack(track));
    } catch {
      registry.logOp!(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (typeof base64 === 'string' && base64.length > MAX_COVER_B64_CHARS) {
      registry.logOp!(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'too-large' };
    }
    if (!validBase64(base64)) {
      registry.logOp!(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'not-found' };
    }
    if (!canWrite(backend)) {
      registry.logOp!(backend, 'saveCover', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    registry.logOp!(backend, 'fetchCover', track.id, true);
    const res = await saveCover(track.id as number, base64);
    // coverPath passes through the native saveCover result so the caller can
    // refresh the track's stored cover_path (auto-fetch + manual buttons).
    const ok = !saveFailed(res);
    registry.logOp!(backend, 'saveCover', track.id, ok);
    return { saved: ok, coverPath: coverPathOf(res), base64 };
  }

  async function fetchMetadata(track: MetadataTrack): Promise<MetadataFetchResult> {
    const backend = await backendFor('metadata');
    if (!getProviders('metadata').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let result: unknown;
    try {
      result = await registry.invokeHook(backend, 'fetchMetadata', hookTrack(track));
    } catch {
      registry.logOp!(backend, 'fetchMetadata', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (!canWrite(backend)) {
      registry.logOp!(backend, 'saveMetadata', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    const fields: Record<string, string | number> = {};
    for (const key of METADATA_FIELDS) {
      const value = result == null ? undefined : (result as Record<string, unknown>)[key];
      if (value === undefined || value === null || value === '') continue;
      const numeric = key === 'year' || key === 'track_number';
      const normalized = numeric ? Number(value) : String(value);
      if (numeric && !Number.isInteger(normalized)) continue;
      if (String(normalized) === String(track[key] ?? '')) continue; // unchanged
      fields[key] = normalized;
    }
    if (Object.keys(fields).length === 0) {
      registry.logOp!(backend, 'fetchMetadata', track.id, true);
      return { saved: false, reason: 'not-found' };
    }
    registry.logOp!(backend, 'fetchMetadata', track.id, true);
    // Stamp provenance with the write: the fields came from an online backend,
    // not from the audio file, so a later "reset from file" knows what it may
    // replace and the UI can label the source.
    const stamp = { ...fields, meta_source: 'plugin' };
    const ok = await updateTrack(track.id as number, stamp);
    registry.logOp!(backend, 'saveMetadata', track.id, ok as boolean);
    return { saved: !!ok, updated: stamp };
  }

  return { getBackend: backendFor, getProviders, fetchLyrics, fetchCover, fetchMetadata };
}
