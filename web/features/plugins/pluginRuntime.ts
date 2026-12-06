// Plugin runtime assembly: registry + metadata registry, built lazily on first
// use. Extracted verbatim from App.tsx; the player/audio/events surface it
// receives is the STABLE live bridge built by usePluginRuntime, whose methods
// dereference the current refs when called. That keeps a plugin activated
// minutes later acting on live playback state and handlers without the runtime
// being rebuilt.
import { getBackbone } from '@/app/instance';
import { createRegistry } from '@/plugins/registry';
import { createMetadataRegistry } from '@/plugins/metadataRegistry';
import { BUILTIN_PLUGINS } from '@/plugins/builtin/index';
import diagnosticsManifest from '@/plugins/builtin/diagnostics/manifest.json';
import * as diagnosticsMain from '@/plugins/builtin/diagnostics/main';
import { createLoader } from '@/plugins/loader';
import { createPluginApi } from '@/plugins/api';
import { plugins } from '@/platform/plugins';
import { settings } from '@/platform/settings';
import { diagnostics } from '@/platform/diagnostics';
import { lyrics } from '@/platform/lyrics';
import { http } from '@/platform/http';
import { tracks } from '@/platform/tracks';
import { library } from '@/platform/library';
import { protectUserMetadata } from '@/domain/metadata/user-protection';
import type { PluginRuntime } from '@/features/plugins/ui/PluginPage';

let pluginRuntime: PluginRuntime | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Player/audio/events surface handed to the plugin runtime. */
/**
 * Plugin writes go through the same updateTrack native command as a user edit,
 * but must not overwrite user-edited descriptive fields (P1-11). The core UPSERT
 * protects re-imports; this covers provider refreshes.
 */
async function updateTrackProtected(id: number, fields: Record<string, unknown>): Promise<unknown> {
  const existing = await library.track(id).catch(() => null);
  return tracks.update({ id, ...protectUserMetadata(existing, fields) });
}

export interface PluginLiveBridge {
  player: {
    getState: () => unknown;
    getTrack: () => unknown;
    play: () => void;
    pause: () => void;
    seek: (time: number) => void;
    next: () => void;
    previous: () => void;
    setVolume: (volume: number) => void;
  };
  audio: { getSource: () => string | null };
  events: {
    on: (channel: string, callback: (payload: unknown) => void, ownerId?: string) => void;
    off: (channel: string, callback: (payload: unknown) => void) => void;
    removeOwner: (ownerId: string) => void;
  };
}

/** Scoped plugin-settings accessor. createPluginApi hands `<pluginId>.<key>`
 *  strings to the app adapter; the shell supplies the codec-backed port. */
export interface PluginSettingsPort {
  get: (scopedKey: string) => Promise<unknown>;
  set: (scopedKey: string, value: unknown) => Promise<unknown>;
}

// createPluginApi scopes plugin settings to `<pluginId>.<settingKey>` before
// they reach the app adapter. Plugin ids are validated as
// [a-z0-9][a-z0-9-]{1,63} (no dots), so the first dot is the boundary.
export function splitPluginSettingKey(scopedKey: string): [string, string] {
  const dot = scopedKey.indexOf('.');
  if (dot < 0) return [scopedKey, ''];
  return [scopedKey.slice(0, dot), scopedKey.slice(dot + 1)];
}

export async function getPluginRuntime(
  liveBridge: PluginLiveBridge,
  pluginSettings: PluginSettingsPort,
): Promise<PluginRuntime> {
  if (pluginRuntime) return pluginRuntime;
  const loader = createLoader({
    readFile: (pluginId: string, relPath: string) => plugins.readFile(pluginId, relPath),
    importUrl: (url: string) => import(/* @vite-ignore */ url),
    createApi: (pluginId: string) => createPluginApi(pluginId, [], {
      bridge: {
        http: {
          getJson: (url: string) => http.getJson(url),
          getBase64: (url: string) => http.getBase64(url),
        },
        stats: {
          query: (params: unknown) => getBackbone().stats.query(params as Record<string, unknown>),
        },
        metadata: {
          getTrackInfo: (id: number) => library.track(id),
          getLyrics: (id: number) => lyrics.get(id).then((r) => (r ? (isRecord(r) ? r['content'] : undefined) : r)),
          getCover: (id: number) => library.track(id).then((t) => {
            if (!isRecord(t)) return null;
            // The native getter tolerates the legacy null path (no "no cover"
            // sentinel), so the value is passed through unchanged.
            return lyrics.getCover(t['cover_path'] as string);
          }),
          saveLyrics: (id: number, content: string) => lyrics.save(id, content),
          saveCover: (id: number, base64: string) => lyrics.saveCover(id, base64),
          updateTrack: updateTrackProtected,
          removeLyrics: (id: number) => lyrics.remove(id),
        },
      },
      player: liveBridge.player,
      audio: liveBridge.audio,
      events: liveBridge.events,
      settings: {
        get: (key: string) => settings.get(key),
        set: (key: string, value: unknown) => settings.set(key, value),
      },
      pluginSettings,
      log: (id: string, level: string, msg: string) => { console.warn(`[plugin:${id}]`, level, msg); diagnostics.log(id, level, msg); },
    }),
    onDenied: (pluginId: string, key: string) => console.warn(`[plugin:${pluginId}] permission denied: ${key}`),
  });
  const registry = createRegistry({
    listPlugins: () => plugins.list(),
    readFile: (pluginId: string, relPath: string) => plugins.readFile(pluginId, relPath),
    loader,
    log: (id: string, level: string, msg: string) => { console.warn(`[plugin:${id}]`, level, msg); diagnostics.log(id, level, msg); },
    getSetting: (k: string) => settings.get(k),
    setSetting: (data: { key: string; value: unknown }) => settings.set(data.key, data.value),
    uninstallPlugin: (id: string) => plugins.uninstall(id),
  });
  for (const b of BUILTIN_PLUGINS) registry.registerBuiltin(b);
  registry.registerBuiltin({ id: 'diagnostics-log', manifestRaw: diagnosticsManifest, builtin: true, module: diagnosticsMain });
  await registry.discover();
  await registry.restoreState();
  const meta = createMetadataRegistry({
    registry,
    getSetting: (k: string) => settings.get(k),
    saveLyrics: (trackId: number, content: string) => lyrics.save(trackId, content),
    saveCover: (trackId: number, base64: string) => lyrics.saveCover(trackId, base64),
    updateTrack: updateTrackProtected,
  });
  pluginRuntime = { registry, meta };
  return pluginRuntime;
}
