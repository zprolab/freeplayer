import { projectPlayerTrack } from '@/plugins/api.js';

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const METADATA_FIELDS = ['title', 'artist', 'album', 'genre', 'year', 'track_number'];
const DEFAULTS = { lyrics: 'lrclib-lyrics', cover: 'itunes-cover', metadata: 'musicbrainz-meta' };
// Hook outputs are attacker-controlled (remote APIs): bound them so a
// plugin cannot push arbitrarily large payloads into the host.
const MAX_COVER_B64_CHARS = 6700000; // ~5 MB of binary
const MAX_LYRICS_CHARS = 512 * 1024;

export interface MetadataRegistryDeps {
  registry: any;
  getSetting: (key: string) => Promise<unknown>;
  saveLyrics: (track: any, content: string) => Promise<any>;
  saveCover: (track: any, base64: string) => Promise<any>;
  updateTrack: (track: any, fields: any) => Promise<any>;
}

export function createMetadataRegistry(deps: MetadataRegistryDeps): any {
  const { registry, getSetting, saveLyrics, saveCover, updateTrack } = deps;

  function getProviders(kind: string): string[] {
    return registry.getPlugins()
      .filter((p: any) => p.status === 'enabled' || p.status === 'active')
      .filter((p: any) => p.manifest && p.manifest.provides && p.manifest.provides[kind])
      .map((p: any) => p.id);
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
    const p = registry.getPlugin(backend);
    return !!(p && Array.isArray(p.perms?.granted) && p.perms.granted.includes('metadata:write'));
  }

  // Provider hooks only need the public track metadata; file paths and other
  // host internals must not cross the hook boundary (the same whitelist is
  // enforced for api.player.getTrack).
  function hookTrack(track: any): any {
    return projectPlayerTrack(track) ?? track;
  }

  async function fetchLyrics(track: any): Promise<any> {
    const backend = await backendFor('lyrics');
    if (!getProviders('lyrics').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let content: any;
    try {
      content = await registry.invokeHook(backend, 'fetchLyrics', hookTrack(track));
    } catch {
      registry.logOp(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (typeof content === 'string' && content.length > MAX_LYRICS_CHARS) {
      registry.logOp(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'too-large' };
    }
    if (!validLyrics(content)) {
      registry.logOp(backend, 'fetchLyrics', track.id, false);
      return { saved: false, reason: 'not-found' };
    }
    if (!canWrite(backend)) {
      registry.logOp(backend, 'saveLyrics', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    registry.logOp(backend, 'fetchLyrics', track.id, true);
    const res = await saveLyrics(track.id, content);
    const ok = !(res && res.success === false);
    registry.logOp(backend, 'saveLyrics', track.id, ok);
    return { saved: ok, content };
  }

  async function fetchCover(track: any): Promise<any> {
    const backend = await backendFor('cover');
    if (!getProviders('cover').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let base64: any;
    try {
      base64 = await registry.invokeHook(backend, 'fetchCover', hookTrack(track));
    } catch {
      registry.logOp(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (typeof base64 === 'string' && base64.length > MAX_COVER_B64_CHARS) {
      registry.logOp(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'too-large' };
    }
    if (!validBase64(base64)) {
      registry.logOp(backend, 'fetchCover', track.id, false);
      return { saved: false, reason: 'not-found' };
    }
    if (!canWrite(backend)) {
      registry.logOp(backend, 'saveCover', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    registry.logOp(backend, 'fetchCover', track.id, true);
    const res = await saveCover(track.id, base64);
    // coverPath passes through the native saveCover result so the caller can
    // refresh the track's stored cover_path (auto-fetch + manual buttons).
    const ok = !(res && res.success === false);
    registry.logOp(backend, 'saveCover', track.id, ok);
    return { saved: ok, coverPath: res && res.coverPath, base64 };
  }

  async function fetchMetadata(track: any): Promise<any> {
    const backend = await backendFor('metadata');
    if (!getProviders('metadata').includes(backend)) return { saved: false, reason: 'no-plugin' };
    let result: any;
    try {
      result = await registry.invokeHook(backend, 'fetchMetadata', hookTrack(track));
    } catch {
      registry.logOp(backend, 'fetchMetadata', track.id, false);
      return { saved: false, reason: 'plugin-error' };
    }
    if (!canWrite(backend)) {
      registry.logOp(backend, 'saveMetadata', track.id, false);
      return { saved: false, reason: 'no-write-permission' };
    }
    const fields: Record<string, any> = {};
    for (const key of METADATA_FIELDS) {
      const value = result?.[key];
      if (value === undefined || value === null || value === '') continue;
      const numeric = key === 'year' || key === 'track_number';
      const normalized = numeric ? Number(value) : String(value);
      if (numeric && !Number.isInteger(normalized)) continue;
      if (String(normalized) === String(track[key] ?? '')) continue; // unchanged
      fields[key] = normalized;
    }
    if (Object.keys(fields).length === 0) {
      registry.logOp(backend, 'fetchMetadata', track.id, true);
      return { saved: false, reason: 'not-found' };
    }
    registry.logOp(backend, 'fetchMetadata', track.id, true);
    // Stamp provenance with the write: the fields came from an online backend,
    // not from the audio file, so a later "reset from file" knows what it may
    // replace and the UI can label the source.
    const stamp = { ...fields, meta_source: 'plugin' };
    const ok = await updateTrack(track.id, stamp);
    registry.logOp(backend, 'saveMetadata', track.id, ok);
    return { saved: !!ok, updated: stamp };
  }

  return { getBackend: backendFor, getProviders, fetchLyrics, fetchCover, fetchMetadata };
}
