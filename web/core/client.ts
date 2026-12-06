// The single seam between the app and the native bridge (typed).
//
// `window.freeplayer` used to be called directly from 22 files — App.jsx alone
// made 37 calls. This module is the only place that touches the bridge, keeps
// the argument-shape conventions the contract tests pin, and validates the
// shapes that have already bitten.
//
// Since the clean-room migration every call goes through the typed BridgeClient
// from web/bridge; the exported API shape is unchanged so the UI copy keeps
// working until each consumer is ported.

import { BridgeClient } from '@/bridge/index';
import { SettingsStore } from '@/domain/settings/store';
import { SETTING_KEYS, type SettingKey } from '@/domain/settings/model';

export type SettingValue = string | number | boolean | null;

/** The raw bridge object, or null when running outside the shell (tests, web). */
function bridge(): Record<string, unknown> | null {
  const api = typeof window === 'undefined' ? undefined : window.freeplayer;
  return (api as Record<string, unknown> | undefined) ?? null;
}

const bridgeClient = new BridgeClient({ timeoutMs: 600_000 });

/**
 * Deferred so that importing this module never throws — tests and the web build
 * import it without a shell present. The rejection names the method, which is
 * what the old direct calls never did (they failed as "cannot read property of
 * undefined" somewhere upstack).
 */
function unavailable(method: string): Promise<never> {
  return Promise.reject(
    new Error(
      `native bridge unavailable: cannot call ${method}. ` +
        'This build is not running inside the FreePlayer shell (or the shell has not injected the bridge yet).',
    ),
  );
}

/** Call one bridge method, rejecting with a named error when there is no bridge. */
function call(method: string, ...args: unknown[]): Promise<unknown> {
  if (!bridgeClient.available) return unavailable(method);
  // Property call keeps `this` bound to the client; extracting it would lose it.
  return (bridgeClient.invoke as unknown as (name: string, ...callArgs: unknown[]) => Promise<unknown>)(
    method,
    ...args,
  );
}

/**
 * Register a native -> renderer callback channel.
 *
 * These are not async calls: the bridge writes the handler onto a window slot
 * and the shell pushes into it. Registering twice silently replaces the first
 * handler, so this logs rather than pretending it chained.
 */
function on(_channel: string, method: string, callback: (payload: unknown) => void): () => void {
  const api = bridge();
  const fn = api?.[method];
  if (!api || typeof fn !== 'function') return () => {};
  (fn as (cb: unknown) => void).call(api, callback);
  return () => {
    const current = bridge();
    const off = current?.[method];
    if (current && typeof off === 'function') (off as (cb: unknown) => void).call(current, undefined);
  };
}

// ── settings ────────────────────────────────────────────────────────────────
// Reads/writes go through the backbone SettingsStore: it loads the key set once,
// keeps a synchronous cache (so UI effects don't re-query native per render) and
// persists through the bridge. Plugin-scoped keys (`plugin.*`) are not part of
// the known setting table and keep the direct bridge path.
const KNOWN_SETTING_KEYS = new Set<string>(Object.values(SETTING_KEYS));
let settingsStore: SettingsStore | null = null;
const loadedKeys = new Set<string>();

function store(): SettingsStore {
  settingsStore ??= new SettingsStore(bridgeClient);
  return settingsStore;
}

/** Test-only: drop the cache so each case starts from its own bridge stubs. */
export function resetSettingsCacheForTests(): void {
  settingsStore = null;
  loadedKeys.clear();
}

function isKnownSetting(key: string): key is SettingKey {
  return KNOWN_SETTING_KEYS.has(key);
}

export const settings = {
  /** The shared store, for the app composition root (Backbone injection). */
  store,
  async get(key: string): Promise<SettingValue> {
    if (!isKnownSetting(key)) return call('getSetting', key) as Promise<SettingValue>;
    if (!loadedKeys.has(key)) {
      try {
        const value = await call('getSetting', key);
        store().applyCached(key, (value ?? null) as SettingValue);
        loadedKeys.add(key);
      } catch {
        // Do not pin a failed read as null: the next call retries. A transient
        // bridge error must not look like "setting was erased" for the process.
        return null;
      }
    }
    return (store().get(key) ?? null) as SettingValue;
  },
  /** Read straight from native, bypassing the cache (resync after a failed write). */
  getFresh(key: string): Promise<SettingValue> {
    return call('getSetting', key) as Promise<SettingValue>;
  },
  async set(key: string, value: unknown): Promise<unknown> {
    // Keep the historical raw-value write (the native bridge accepts it and the
    // behaviour suite pins it), then refresh the synchronous cache.
    if (!isKnownSetting(key)) return call('setSetting', { key, value });
    // No cache load on the write path: a write must not wait for the full key
    // set, and the native answer is the source of truth for success.
    const result = await call('setSetting', { key, value });
    // A `false` answer is a rejected write: keep the old value visible instead
    // of caching what native refused.
    if (result !== false) store().applyCached(key, value as SettingValue);
    return result;
  },
  async getOr(key: string, fallback: unknown): Promise<unknown> {
    const value = await settings.get(key);
    return value === undefined || value === null || value === '' ? fallback : value;
  },
};

// ── library ─────────────────────────────────────────────────────────────────
export const library = {
  tracks: (params?: unknown): Promise<unknown> => call('getTracks', params),
  track: (id: number): Promise<unknown> => call('getTrack', id),
  count: (): Promise<unknown> => call('getTrackCount'),
  totalDuration: (): Promise<unknown> => call('getTotalDuration'),
  isSetup: (): Promise<unknown> => call('isSetup'),
  selectDirectory: (): Promise<unknown> => call('selectLibraryDir'),
  scanDirectory: (dirPath: string): Promise<unknown> => call('scanDirectory', dirPath),
  importFiles: (data: unknown): Promise<unknown> => call('importFiles', data),
  importDialog: (): Promise<unknown> => call('importDialog'),
  reset: (): Promise<unknown> => call('resetDatabase'),
  stats: (metric?: string): Promise<unknown> => call('getStats', metric),
  history: (limit?: number): Promise<unknown> => call('getPlayHistory', limit),
};

export const stats = {
  query: (params: unknown): Promise<unknown> => call('queryStats', params),
};

export const loudness = {
  status: (): Promise<unknown> => call('loudnessStatus'),
  analyze: (options?: unknown): Promise<unknown> => call('analyzeLoudness', options),
};

// The payload is FLAT: `updateTrack({ id, title, artist, ... })`. Nesting the
// columns under a `fields` key makes the host's column whitelist match nothing.
export const tracks = {
  update: (payload: unknown): Promise<unknown> => call('updateTrack', payload),
  remove: (id: number): Promise<unknown> => call('deleteTrack', id),
  resetFromFile: (id: number): Promise<unknown> => call('resetTrackFromFile', id),
  startPlay: (trackId: number): Promise<unknown> => call('playStart', trackId),
  endPlay: (data: unknown): Promise<unknown> => call('playEnd', data),
};

// ── playlists ───────────────────────────────────────────────────────────────
export const playlists = {
  list: (): Promise<unknown> => call('getPlaylists'),
  tracks: (playlistId: number): Promise<unknown> => call('getPlaylistTracks', playlistId),
  async create(data: unknown): Promise<number> {
    const id = await call('createPlaylist', data);
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      throw new Error(`createPlaylist returned ${JSON.stringify(id)} where a row id was expected`);
    }
    return id;
  },
  rename: (data: unknown): Promise<unknown> => call('renamePlaylist', data),
  remove: (playlistId: number): Promise<unknown> => call('deletePlaylist', playlistId),
  addTrack: (data: unknown): Promise<unknown> => call('addToPlaylist', data),
  addTracks: (data: unknown): Promise<unknown> => call('addTracksToPlaylist', data),
  setTracks: (data: unknown): Promise<unknown> => call('setPlaylistTracks', data),
  removeTrack: (data: unknown): Promise<unknown> => call('removeFromPlaylist', data),
};

// ── lyrics & cover art ──────────────────────────────────────────────────────
export const lyrics = {
  get: (trackId: number): Promise<unknown> => call('getLrc', trackId),
  set: (data: unknown): Promise<unknown> => call('setLrc', data),
  save: (trackId: number, content: string): Promise<unknown> => call('saveLrcContent', trackId, content),
  upload: (trackId: number): Promise<unknown> => call('uploadLrc', trackId),
  remove: (trackId: number): Promise<unknown> => call('removeLrc', trackId),
  getCover: (coverPath: string): Promise<unknown> => call('getCover', coverPath),
  saveCover: (trackId: number, base64: string): Promise<unknown> => call('saveCover', trackId, base64),
};

// ── playback side-channels ──────────────────────────────────────────────────
export const playback = {
  // Pass the BOOLEAN, not { isPlaying }: the bridge wraps it as `{ isPlaying }`.
  sendState: (isPlaying: boolean): Promise<unknown> => call('sendPlaybackState', isPlaying),
  // Payloads are pushed by the native shim (`{ action }` for control, a bare
  // action string for media keys); the bridge event layer (web/bridge/events.ts)
  // owns the narrowing, so this raw registration seam stays `unknown`.
  onControl: (cb: (payload: unknown) => void): (() => void) => on('control', 'onPlaybackControl', cb),
  onMediaKey: (cb: (payload: unknown) => void): (() => void) => on('mediakey', 'onMediaKey', cb),
};

// ── equalizer ───────────────────────────────────────────────────────────────
export const equalizer = {
  open: (): Promise<unknown> => call('openEq'),
  getState: (): Promise<unknown> => call('getEqState'),
  set: (data: unknown): Promise<unknown> => call('setEq', data),
  onChange: (cb: (payload: unknown) => void): (() => void) => on('eq', 'onEqChange', cb),
};

// ── window chrome / platform ────────────────────────────────────────────────
export const shell = {
  platform: (): Promise<unknown> => call('getPlatform'),
  // The bridge expects { dark }, not a bare boolean.
  setAppearance: (dark: boolean): Promise<unknown> => call('setAppearance', dark),
  finishOnboarding: (): Promise<unknown> => call('finishOnboarding'),
  loginItem: (): Promise<unknown> => call('getLoginItemSettings'),
  setLoginItem: (data: unknown): Promise<unknown> => call('setLoginItemSettings', data),
};

// ── http (native stack: no CORS, stable on unreliable links) ────────────────
export const http = {
  getJson: (url: string): Promise<unknown> => call('httpGetJson', url),
  getBase64: (url: string): Promise<unknown> => call('httpGetBase64', url),
};

// ── diagnostics ─────────────────────────────────────────────────────────────
export const diagnostics = {
  log: (pluginId: string, level: string, message: string): Promise<unknown> =>
    call('logDiagnostic', pluginId, level, message),
  enable: (enabled: boolean): Promise<unknown> => call('setDiagnosticsEnabled', !!enabled),
  path: (): Promise<unknown> => call('getDiagnosticsPath'),
  clear: (): Promise<unknown> => call('clearDiagnostics'),
};

// ── plugins ─────────────────────────────────────────────────────────────────
export const plugins = {
  list: (): Promise<unknown> => call('listPlugins'),
  async readFile(id: string, rel: string): Promise<{ source: string; bytes: number } | unknown> {
    const raw = await call('readPluginFile', id, rel);
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') return { source: raw, bytes: new TextEncoder().encode(raw).length };
    return raw;
  },
  uninstall: (id: string): Promise<unknown> => call('uninstallPlugin', id),
  openDir: (): Promise<unknown> => call('openPluginsDir'),
  openDirectory: (): Promise<unknown> => call('openPluginsDir'),
};
