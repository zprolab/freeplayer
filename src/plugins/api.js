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
  let hits = [];
  return () => {
    const now = Date.now();
    hits = hits.filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX) return false;
    hits.push(now);
    return true;
  };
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
function scopedSettingKey(pluginId, key) {
  const prefix = `plugin.${pluginId}.`;
  return key.startsWith(prefix) ? key : prefix + key;
}

export function createPluginApi(pluginId, granted, deps) {
  const rate = makeRateLimit();
  const gateWrite = (method) => (...args) => {
    if (!rate()) return Promise.reject(new Error('rate limit'));
    return Promise.resolve().then(() => method(...args));
  };
  const player = deps.player || NOOP_PLAYER;
  const events = deps.events || NOOP_EVENTS;
  const audio = deps.audio || (deps.bridge && deps.bridge.audio) || NOOP_AUDIO;
  const stats = (deps.bridge && deps.bridge.stats) || NOOP_STATS;
  return {
    http: {
      getJson: (url) => deps.bridge.http.getJson(url),
      getBase64: (url) => deps.bridge.http.getBase64(url),
    },
    player: {
      getState: () => player.getState(),
      getTrack: () => player.getTrack(),
      play: () => player.play(),
      pause: () => player.pause(),
      seek: (t) => player.seek(t),
      next: () => player.next(),
      previous: () => player.previous(),
      setVolume: (v) => player.setVolume(v),
    },
    audio: {
      getSource: () => audio.getSource(),
    },
    stats: {
      query: (params) => stats.query(params),
    },
    metadata: {
      getTrackInfo: (id) => deps.bridge.metadata.getTrackInfo(id),
      getLyrics: (id) => deps.bridge.metadata.getLyrics(id),
      getCover: (id) => deps.bridge.metadata.getCover(id),
      saveLyrics: gateWrite((id, content) => {
        const text = typeof content === 'string' ? content : '';
        if (text.length > MAX_LYRICS_CHARS) return Promise.reject(new Error('lyrics too large'));
        return deps.bridge.metadata.saveLyrics(id, text);
      }),
      saveCover: gateWrite((id, base64) => {
        const data = typeof base64 === 'string' ? base64 : '';
        if (data.length > MAX_COVER_B64_CHARS) return Promise.reject(new Error('cover too large'));
        return deps.bridge.metadata.saveCover(id, data);
      }),
      updateTrack: gateWrite((id, fields) => {
        const clean = {};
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
      removeLyrics: gateWrite((id) => deps.bridge.metadata.removeLyrics(id)),
    },
    settings: {
      get: (key) => deps.settings.get(scopedSettingKey(pluginId, key)),
      set: (key, value) => deps.settings.set(scopedSettingKey(pluginId, key), value),
    },
    pluginSettings: {
      get: (key) => deps.pluginSettings.get(`${pluginId}.${key}`),
      set: (key, value) => deps.pluginSettings.set(`${pluginId}.${key}`, value),
    },
    events: {
      // Listener registrations are owner-tagged so the host can drop every
      // listener of a plugin on deactivate (hooks.js createEventBus is
      // owner-aware). removeOwner is intentionally not reachable through the
      // permission proxy for plugins — the loader calls it on the ungated
      // executor api at deactivate time.
      on: (channel, cb) => events.on(channel, cb, pluginId),
      off: (channel, cb) => events.off(channel, cb),
      removeOwner: (ownerId) => events.removeOwner(ownerId),
    },
    log: (level, msg) => deps.log(pluginId, level, msg),
    meta: { info: { id: pluginId, name: '', version: '' } },
  };
}

export function wrapApi(pluginId, granted, api, onDenied) {
  return createPermissionProxy(pluginId, granted, api, onDenied);
}
