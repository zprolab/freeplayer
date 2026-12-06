import { createPermissionProxy } from '@/plugins/permissions';

const UPDATE_WHITELIST = ['title', 'artist', 'album', 'genre', 'year', 'track_number'];
const RATE_WINDOW_MS = 10000;
const RATE_MAX = 20;
// Per-call payload caps. The rate limit alone does not bound SIZE: 20 calls per
// 10s of an unbounded lyrics/cover payload let a metadata:write plugin write
// arbitrarily large files into the user's library. Mirrors the 512KB cap the
// metadataRegistry fetch path already applies to the same native writers.
const MAX_LYRICS_CHARS = 256 * 1024;
const MAX_COVER_B64_CHARS = 512 * 1024;
const MAX_FIELD_CHARS = 4096;
const MAX_YEAR = 9999;

function makeRateLimit(): () => boolean {
  let hits: number[] = [];
  return () => {
    const now = Date.now();
    hits = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX) return false;
    hits.push(now);
    return true;
  };
}

/** The playback scalars handed to plugins (`api.player.getState`). */
export interface PlayerStateProjection {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  playMode: string;
}

/** The metadata whitelist handed to plugins (`api.player.getTrack`). */
export type PlayerTrackProjection = Record<string, unknown>;

// Player projections handed to plugins: the raw App state (all library tracks
// with absolute file_path, playlists, libraryDir) and the raw track row (file
// paths, cover/lrc source paths) are host internals. They also cannot cross the
// worker boundary — an HTMLAudioElement in particular throws DataCloneError
// inside postMessage, which used to leave the plugin's api promise pending
// forever. Plugins get exactly the fields their documented API promises.
const PLAYER_TRACK_FIELDS = [
  'id', 'title', 'artist', 'album', 'duration', 'year', 'genre', 'track_number',
];

export function projectPlayerState(state: unknown): PlayerStateProjection {
  const src = (state && typeof state === 'object' ? state : {}) as Record<string, unknown>;
  // Normalise the always-present scalars so a plugin never sees a missing key
  // (or a DOM/state object) where the API contract promises a number/boolean.
  return {
    isPlaying: !!src.isPlaying,
    currentTime: Number.isFinite(src.currentTime) ? src.currentTime as number : 0,
    duration: Number.isFinite(src.duration) ? src.duration as number : 0,
    volume: Number.isFinite(src.volume) ? src.volume as number : 0,
    playMode: typeof src.playMode === 'string' ? src.playMode : 'sequential',
  };
}

// Whitelisted track metadata only: no file paths, no cover/lrc source paths,
// no DOM references, no host-only columns.
export function projectPlayerTrack(track: unknown): PlayerTrackProjection | null {
  if (!track || typeof track !== 'object') return null;
  const source = track as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const key of PLAYER_TRACK_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, key)) projected[key] = source[key];
  }
  return projected;
}

/** `api.http` — the permission-gated HTTP surface plugins get. */
export interface PluginHttpNamespace {
  getJson(url: string): Promise<unknown>;
  getBase64(url: string): Promise<unknown>;
}

/** `api.player` — playback state/control projections. */
export interface PluginPlayerNamespace {
  getState(): PlayerStateProjection;
  getTrack(): PlayerTrackProjection | null;
  play(): unknown;
  pause(): unknown;
  seek(seconds: number): unknown;
  next(): unknown;
  previous(): unknown;
  setVolume(volume: number): unknown;
}

/** `api.metadata` — the host-owned metadata writers. Extra methods may appear
 *  through the permission proxy (deleteTrack is declared for the admin gate),
 *  so unknown member names stay `unknown`. */
export interface PluginMetadataNamespace {
  getTrackInfo(id: number): Promise<unknown>;
  getLyrics(id: number): Promise<unknown>;
  getCover(id: number): Promise<unknown>;
  saveLyrics(id: number, content: string): Promise<unknown>;
  saveCover(id: number, base64: string): Promise<unknown>;
  updateTrack(id: number, fields: Record<string, unknown>): Promise<unknown>;
  removeLyrics(id: number): Promise<unknown>;
  [method: string]: unknown;
}

/** `api.settings` / `api.pluginSettings` — both are keyed string stores; the
 *  values are plugin-owned JSON scalars, so reads are `unknown`. */
export interface PluginSettingsNamespace {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<unknown>;
  [method: string]: unknown;
}

/** `api.pluginSettings` returns synchronously decoded values (no bridge round
 *  trip) and therefore does not promise a Promise. */
export interface PluginSettingsIo {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
}

/** `api.events` — the host event bus, owner-tagged with the plugin id. */
export interface PluginEventNamespace {
  on(channel: string, cb: (payload: unknown) => void): void;
  off(channel: string, cb: (payload: unknown) => void): void;
  removeOwner(ownerId: string): void;
}

export interface PluginMetaInfo {
  id: string;
  name: string;
  version: string;
}

/** The object `activate(api)` receives. Shapes are exact for what the runtime
 *  builds; the index signature keeps the worker's dynamic `api.<ns>.<method>`
 *  dispatch (and permission-proxy tests) representable without `any`. */
export interface PluginApi {
  http: PluginHttpNamespace;
  player: PluginPlayerNamespace;
  audio: { getSource(): unknown };
  stats: { query(params: unknown): Promise<unknown> };
  metadata: PluginMetadataNamespace;
  settings: PluginSettingsNamespace;
  pluginSettings: PluginSettingsIo;
  events: PluginEventNamespace;
  log(level: string, msg: string): void;
  meta: { info: PluginMetaInfo };
  [member: string]: unknown;
}

/** Host injection points for `createPluginApi`. The page supplies the real
 *  bridge-backed adapters; unit tests supply narrow doubles. */
export interface PluginApiDeps {
  bridge: {
    http: PluginHttpNamespace;
    stats?: { query(params: unknown): Promise<unknown> };
    audio?: { getSource(): unknown };
    metadata: {
      getTrackInfo(id: number): Promise<unknown>;
      getLyrics(id: number): Promise<unknown>;
      getCover(id: number): Promise<unknown>;
      saveLyrics(id: number, content: string): Promise<unknown>;
      saveCover(id: number, base64: string): Promise<unknown>;
      updateTrack(id: number, fields: Record<string, unknown>): Promise<unknown>;
      removeLyrics(id: number): Promise<unknown>;
    };
  };
  player?: {
    getState(): unknown;
    getTrack(): unknown;
    play(): unknown;
    pause(): unknown;
    seek(seconds: number): unknown;
    next(): unknown;
    previous(): unknown;
    setVolume(volume: number): unknown;
  };
  audio?: { getSource(): unknown };
  events?: {
    on(channel: string, cb: (payload: unknown) => void, ownerId?: string): void;
    off(channel: string, cb: (payload: unknown) => void): void;
    removeOwner(ownerId: string): void;
  };
  settings: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<unknown>;
  };
  pluginSettings: PluginSettingsIo;
  log: (pluginId: string, level: string, msg: string) => void;
}

// Host integration: App.jsx passes a LIVE bridge object whose player/audio/
// events methods dereference the current handlers and event bus when called.
// There is deliberately no global fallback — a `window.__fpRuntimeState` relay
// meant every plugin call was also a lookup through a window slot that App had
// to keep in sync. When deps are absent (unit tests, plain web build) the api
// degrades to inert noops instead of throwing at activation time.
const noop = (): void => {};
const NOOP_PLAYER: NonNullable<PluginApiDeps['player']> = {
  getState: () => ({ isPlaying: false, currentTime: 0, duration: 0 }),
  getTrack: () => null,
  play: noop, pause: noop, seek: noop, next: noop, previous: noop, setVolume: noop,
};
const NOOP_EVENTS: NonNullable<PluginApiDeps['events']> = { on: noop, off: noop, removeOwner: noop };
const NOOP_AUDIO: { getSource(): unknown } = { getSource: () => null };
const NOOP_STATS: { query(params: unknown): Promise<unknown> } = { query: () => Promise.reject(new Error('stats query unavailable')) };

// api.settings.* must never reach the global settings table: a plugin with
// settings:read could otherwise read other plugins' secrets
// (plugin.<id>.apiToken) and the plugin_perms_* blobs, and settings:write
// could rewrite other plugins' permissions. Every read/write is forced into
// the plugin's own namespace `plugin.<pluginId>.<key>` (keys already under
// that exact namespace are not double-prefixed).
function scopedSettingKey(pluginId: string, key: string): string {
  const prefix = `plugin.${pluginId}.`;
  return key.startsWith(prefix) ? key : prefix + key;
}

export function createPluginApi(pluginId: string, _granted: string[], deps: PluginApiDeps): PluginApi {
  const rate = makeRateLimit();
  const gateWrite = <Args extends unknown[], Result>(method: (...methodArgs: Args) => Result) =>
    async (...args: Args): Promise<unknown> => {
      if (!rate()) throw new Error('rate limit');
      return method(...args);
    };
  const player = deps.player || NOOP_PLAYER;
  const events = deps.events || NOOP_EVENTS;
  const audio = deps.audio || (deps.bridge && deps.bridge.audio) || NOOP_AUDIO;
  const stats = (deps.bridge && deps.bridge.stats) || NOOP_STATS;
  return {
    http: {
      getJson: (url: string) => deps.bridge.http.getJson(url),
      getBase64: (url: string) => deps.bridge.http.getBase64(url),
    },
    player: {
      // Sanitise at the api boundary as well as in App.jsx: a host bridge
      // (page or future host) cannot leak raw state through this api.
      getState: () => projectPlayerState(player.getState()),
      getTrack: () => projectPlayerTrack(player.getTrack()),
      play: () => player.play(),
      pause: () => player.pause(),
      seek: (t: number) => player.seek(t),
      next: () => player.next(),
      previous: () => player.previous(),
      setVolume: (v: number) => player.setVolume(v),
    },
    audio: {
      getSource: () => audio.getSource(),
    },
    stats: {
      query: (params: unknown) => stats.query(params),
    },
    metadata: {
      getTrackInfo: (id: number) => deps.bridge.metadata.getTrackInfo(id),
      getLyrics: (id: number) => deps.bridge.metadata.getLyrics(id),
      getCover: (id: number) => deps.bridge.metadata.getCover(id),
      saveLyrics: gateWrite((id: number, content: unknown) => {
        const text = typeof content === 'string' ? content : '';
        if (text.length > MAX_LYRICS_CHARS) return Promise.reject(new Error('lyrics too large'));
        return deps.bridge.metadata.saveLyrics(id, text);
      }),
      saveCover: gateWrite((id: number, base64: unknown) => {
        const data = typeof base64 === 'string' ? base64 : '';
        if (data.length > MAX_COVER_B64_CHARS) return Promise.reject(new Error('cover too large'));
        return deps.bridge.metadata.saveCover(id, data);
      }),
      updateTrack: gateWrite((id: number, fields: unknown) => {
        const source = (fields ?? {}) as Record<string, unknown>;
        const clean: Record<string, string | number> = {};
        for (const k of UPDATE_WHITELIST) {
          const v = source[k];
          if (v === undefined) continue;
          if (k === 'year') {
            const y = Number(v);
            if (!Number.isFinite(y) || y < 0 || y > MAX_YEAR) continue;
            clean[k] = Math.round(y);
            continue;
          }
          if (k === 'track_number') {
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) continue;
            clean[k] = Math.round(n);
            continue;
          }
          // Text fields: bound the length and drop null (a NULL artist/album
          // reaches UI code that assumes strings — e.g. TrackPicker's search).
          if (v == null) continue;
          clean[k] = String(v).slice(0, MAX_FIELD_CHARS);
        }
        return deps.bridge.metadata.updateTrack(id, clean);
      }),
      removeLyrics: gateWrite((id: number) => deps.bridge.metadata.removeLyrics(id)),
    },
    settings: {
      get: (key: string) => deps.settings.get(scopedSettingKey(pluginId, key)),
      set: (key: string, value: unknown) => deps.settings.set(scopedSettingKey(pluginId, key), value),
    },
    pluginSettings: {
      get: (key: string) => deps.pluginSettings.get(`${pluginId}.${key}`),
      set: (key: string, value: unknown) => deps.pluginSettings.set(`${pluginId}.${key}`, value),
    },
    events: {
      // Listener registrations are owner-tagged so the host can drop every
      // listener of a plugin on deactivate (hooks.js createEventBus is
      // owner-aware). removeOwner is intentionally not reachable through the
      // permission proxy for plugins — the loader calls it on the ungated
      // executor api at deactivate time.
      on: (channel: string, cb: (payload: unknown) => void) => events.on(channel, cb, pluginId),
      off: (channel: string, cb: (payload: unknown) => void) => events.off(channel, cb),
      removeOwner: (ownerId: string) => events.removeOwner(ownerId),
    },
    log: (level: string, msg: string) => deps.log(pluginId, level, msg),
    meta: { info: { id: pluginId, name: '', version: '' } },
  };
}

export function wrapApi<T extends object>(pluginId: string, granted: string[], api: T, onDenied: (method: string) => void): T {
  return createPermissionProxy(pluginId, granted, api, onDenied);
}
