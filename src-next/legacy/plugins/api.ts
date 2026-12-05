import { createPermissionProxy } from '@/plugins/permissions.js';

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

function makeRateLimit() {
  let hits: number[] = [];
  return () => {
    const now = Date.now();
    hits = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX) return false;
    hits.push(now);
    return true;
  };
}

// Player projections handed to plugins: the raw App state (all library tracks
// with absolute file_path, playlists, libraryDir) and the raw track row (file
// paths, cover/lrc source paths) are host internals. They also cannot cross the
// worker boundary — an HTMLAudioElement in particular throws DataCloneError
// inside postMessage, which used to leave the plugin's api promise pending
// forever. Plugins get exactly the fields their documented API promises.
const PLAYER_TRACK_FIELDS = [
  'id', 'title', 'artist', 'album', 'duration', 'year', 'genre', 'track_number',
];

export function projectPlayerState(state: any): Record<string, any> {
  const src: any = state && typeof state === 'object' ? state : {};
  // Normalise the always-present scalars so a plugin never sees a missing key
  // (or a DOM/state object) where the API contract promises a number/boolean.
  return {
    isPlaying: !!src.isPlaying,
    currentTime: Number.isFinite(src.currentTime) ? src.currentTime : 0,
    duration: Number.isFinite(src.duration) ? src.duration : 0,
    volume: Number.isFinite(src.volume) ? src.volume : 0,
    playMode: typeof src.playMode === 'string' ? src.playMode : 'sequential',
  };
}

// Whitelisted track metadata only: no file paths, no cover/lrc source paths,
// no DOM references, no host-only columns.
export function projectPlayerTrack(track: any): Record<string, any> | null {
  if (!track || typeof track !== 'object') return null;
  const projected: Record<string, any> = {};
  for (const key of PLAYER_TRACK_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(track, key)) projected[key] = track[key];
  }
  return projected;
}

// Host integration: App.jsx passes a LIVE bridge object whose player/audio/
// events methods dereference the current handlers and event bus when called.
// There is deliberately no global fallback — a `window.__fpRuntimeState` relay
// meant every plugin call was also a lookup through a window slot that App had
// to keep in sync. When deps are absent (unit tests, plain web build) the api
// degrades to inert noops instead of throwing at activation time.
const noop = () => {};
const NOOP_PLAYER = {
  getState: () => ({ isPlaying: false, currentTime: 0, duration: 0 }),
  getTrack: () => null,
  play: noop, pause: noop, seek: noop, next: noop, previous: noop, setVolume: noop,
};
const NOOP_EVENTS = { on: noop, off: noop, removeOwner: noop };
const NOOP_AUDIO = { getSource: () => null };
const NOOP_STATS = { query: () => Promise.reject(new Error('stats query unavailable')) };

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

export function createPluginApi(pluginId: string, _granted: string[], deps: any): any {
  const rate = makeRateLimit();
  const gateWrite = (method: (...methodArgs: any[]) => any) => (...args: any[]): Promise<any> => {
    if (!rate()) return Promise.reject(new Error('rate limit'));
    return Promise.resolve().then(() => method(...args));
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
      // Sanitise at the api boundary as well as in App.jsx: any host bridge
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
      query: (params: any) => stats.query(params),
    },
    metadata: {
      getTrackInfo: (id: any) => deps.bridge.metadata.getTrackInfo(id),
      getLyrics: (id: any) => deps.bridge.metadata.getLyrics(id),
      getCover: (id: any) => deps.bridge.metadata.getCover(id),
      saveLyrics: gateWrite((id: any, content: any) => {
        const text = typeof content === 'string' ? content : '';
        if (text.length > MAX_LYRICS_CHARS) return Promise.reject(new Error('lyrics too large'));
        return deps.bridge.metadata.saveLyrics(id, text);
      }),
      saveCover: gateWrite((id: any, base64: any) => {
        const data = typeof base64 === 'string' ? base64 : '';
        if (data.length > MAX_COVER_B64_CHARS) return Promise.reject(new Error('cover too large'));
        return deps.bridge.metadata.saveCover(id, data);
      }),
      updateTrack: gateWrite((id: any, fields: any) => {
        const clean: Record<string, any> = {};
        for (const k of UPDATE_WHITELIST) {
          const v = fields?.[k];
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
      removeLyrics: gateWrite((id: any) => deps.bridge.metadata.removeLyrics(id)),
    },
    settings: {
      get: (key: string) => deps.settings.get(scopedSettingKey(pluginId, key)),
      set: (key: string, value: any) => deps.settings.set(scopedSettingKey(pluginId, key), value),
    },
    pluginSettings: {
      get: (key: string) => deps.pluginSettings.get(`${pluginId}.${key}`),
      set: (key: string, value: any) => deps.pluginSettings.set(`${pluginId}.${key}`, value),
    },
    events: {
      // Listener registrations are owner-tagged so the host can drop every
      // listener of a plugin on deactivate (hooks.js createEventBus is
      // owner-aware). removeOwner is intentionally not reachable through the
      // permission proxy for plugins — the loader calls it on the ungated
      // executor api at deactivate time.
      on: (channel: string, cb: (payload: any) => void) => events.on(channel, cb, pluginId),
      off: (channel: string, cb: (payload: any) => void) => events.off(channel, cb),
      removeOwner: (ownerId: string) => events.removeOwner(ownerId),
    },
    log: (level: string, msg: string) => deps.log(pluginId, level, msg),
    meta: { info: { id: pluginId, name: '', version: '' } },
  };
}

export function wrapApi(pluginId: string, granted: string[], api: any, onDenied: (method: string) => void): any {
  return createPermissionProxy(pluginId, granted, api, onDenied);
}
