// React adapter for the plugin runtime: owns the lazy runtime instance, the
// live player/audio/events bridge it is handed, and the playback/track state
// forwarded to plugin listeners. Extracted verbatim from App.tsx so the shell
// only composes the feature; the wiring order and dependency arrays are
// unchanged.
import { reportError } from '@/platform/error-bus';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject } from 'react';
import { createEventBus, type EventBus } from '@/plugins/hooks';
import { projectPlayerState, projectPlayerTrack } from '@/plugins/api';
import { useAutoMeta, type AutoMetaRegistry } from '@/features/metadata/useAutoMeta';
import type { MetadataTrack } from '@/plugins/metadataRegistry';
import type { MetaTrack } from '@/features/metadata/metaPersistence';
import type { PluginRuntime } from '@/features/plugins/ui/PluginPage';
import {
  getPluginRuntime, type PluginLiveBridge, type PluginSettingsPort,
} from '@/features/plugins/pluginRuntime';
import type { PlayerAction, PlayerState } from '@/shell/PlayerProvider';

/** State the plugin bridge dereferences lazily on every call. */
interface PluginBridgeHost {
  state: PlayerState;
  togglePlayPause: () => void;
  handleNext: () => void;
  handlePrev: () => void;
  handleSeek: (time: number) => void;
  handleVolumeChange: (volume: number) => void;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
}

/** The auto-fetch hook's structural track subset widened to the metadata
 *  registry's row shape; only tracks with a usable id reach the providers. */
function metadataTrackOf(track: MetaTrack): MetadataTrack | null {
  const id = track.id;
  if (typeof id !== 'number') return null;
  return { ...track, id };
}

export interface UsePluginRuntimeInput {
  state: PlayerState;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  dispatch: Dispatch<PlayerAction>;
  togglePlayPause: () => void;
  handleNext: () => void;
  handlePrev: () => void;
  handleSeek: (time: number) => void;
  handleVolumeChange: (volume: number) => void;
  /** Codec-backed `<pluginId>.<key>` accessor assembled by the shell. */
  pluginSettings: PluginSettingsPort;
}

export interface PluginRuntimeState {
  pluginRuntime: PluginRuntime | null;
  meta: PluginRuntime['meta'] | null;
}

export function usePluginRuntime({
  state, audioRef, dispatch,
  togglePlayPause, handleNext, handlePrev, handleSeek, handleVolumeChange,
  pluginSettings,
}: UsePluginRuntimeInput): PluginRuntimeState {
  const [pluginRuntime, setPluginRuntime] = useState<PluginRuntime | null>(null);
  const meta = pluginRuntime?.meta ?? null;

  // The auto-fetch hook declares its own structural track subset; adapt the
  // typed metadata registry to it without rebuilding per render (the hook
  // re-resolves backends when this object's identity changes).
  const autoMeta = useMemo<AutoMetaRegistry | null>(() => {
    if (!meta) return null;
    return {
      getBackend: (kind) => meta.getBackend(kind),
      fetchLyrics: async (track) => {
        const row = metadataTrackOf(track);
        if (!row) return { saved: false };
        const result = await meta.fetchLyrics(row);
        return { saved: result.saved, content: result.content, reason: result.reason };
      },
      fetchCover: async (track) => {
        const row = metadataTrackOf(track);
        if (!row) return { saved: false };
        const result = await meta.fetchCover(row);
        return { saved: result.saved, coverPath: result.coverPath, reason: result.reason };
      },
      fetchMetadata: async (track) => {
        const row = metadataTrackOf(track);
        if (!row) return { saved: false };
        const result = await meta.fetchMetadata(row);
        return { saved: result.saved, updated: result.updated, reason: result.reason };
      },
    };
  }, [meta]);

  useAutoMeta(state.currentTrack, autoMeta, dispatch);

  // Plugin bridge: player/audio/events handed to the plugin runtime. The refs
  // below are re-assigned every render, and liveBridge dereferences them when
  // CALLED, so the bridge always reflects the current state/handlers without
  // being rebuilt or relayed through a window global.
  const stateRef = useRef(state);
  stateRef.current = state;
  // One bus per App instance, created on first use. `useRef(createEventBus())`
  // built a NEW bus on every render and kept only the first, so plugins could
  // subscribe to an object nobody emitted on. The getter is called from effects
  // and bridge callbacks — never during render — so it both keeps the identity
  // and avoids writing a ref in the render phase.
  const eventBusRef = useRef<EventBus | null>(null);
  const eventBus = (): EventBus => {
    let bus = eventBusRef.current;
    if (!bus) {
      bus = createEventBus();
      eventBusRef.current = bus;
    }
    return bus;
  };
  const registryRef = useRef<PluginRuntime['registry'] | null>(null);
  registryRef.current = pluginRuntime?.registry ?? null;
  const pluginBridgeRef = useRef<PluginBridgeHost>({
    state, togglePlayPause, handleNext, handlePrev, handleSeek, handleVolumeChange, audioRef,
  });
  pluginBridgeRef.current = { state, togglePlayPause, handleNext, handlePrev, handleSeek, handleVolumeChange, audioRef };

  const liveBridge = useMemo<PluginLiveBridge>(() => ({
    player: {
      // Never hand plugins the raw App state/row: it carries the whole library
      // (absolute file_path), playlists, libraryDir and the DOM audio element,
      // which is not structured-cloneable and used to hang plugin api calls.
      getState: () => projectPlayerState(pluginBridgeRef.current.state),
      getTrack: () => projectPlayerTrack(pluginBridgeRef.current.state.currentTrack),
      play: () => { if (!pluginBridgeRef.current.state.isPlaying) pluginBridgeRef.current.togglePlayPause(); },
      pause: () => { if (pluginBridgeRef.current.state.isPlaying) pluginBridgeRef.current.togglePlayPause(); },
      seek: (t: number) => pluginBridgeRef.current.handleSeek(t),
      next: () => pluginBridgeRef.current.handleNext(),
      previous: () => pluginBridgeRef.current.handlePrev(),
      setVolume: (v: number) => pluginBridgeRef.current.handleVolumeChange(v),
    },
    audio: { getSource: () => (pluginBridgeRef.current.audioRef.current ? pluginBridgeRef.current.audioRef.current.src : null) },
    events: {
      on: (channel: string, cb: (payload: unknown) => void, ownerId?: string) => eventBus().on(channel, cb, ownerId),
      off: (channel: string, cb: (payload: unknown) => void) => eventBus().off(channel, cb),
      removeOwner: (ownerId: string) => eventBus().removeOwner(ownerId),
    },
  }), []);

  // Plugin runtime: registry + metadata registry (auto-fetch pipeline).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rt = await getPluginRuntime(liveBridge, pluginSettings);
        if (cancelled) return;
        setPluginRuntime(rt);
      } catch (err: unknown) {
        reportError(err, 'Initialize plugin runtime');
        console.warn('Plugin runtime init failed:', err instanceof Error ? err.message : err);
      }
    })();
    return () => { cancelled = true; };
  }, [liveBridge, dispatch, pluginSettings]);

  // Forward playback/track state to plugin listeners (api.events) and to the
  // registry (lazy-activation hooks onTrackChanged / onPlaybackChanged).
  // registryRef keeps the registry out of the deps so runtime init doesn't
  // cause spurious re-emits; the ref always holds the latest instance.
  useEffect(() => {
    if (!state.currentTrack) return;
    eventBus().emit('trackChanged', state.currentTrack);
    registryRef.current?.emit('trackChanged', state.currentTrack);
  }, [state.currentTrack]);

  useEffect(() => {
    const payload = {
      isPlaying: state.isPlaying, currentTime: state.currentTime, duration: state.duration,
    };
    eventBus().emit('playbackChanged', payload);
    registryRef.current?.emit('playbackChanged', payload);
  }, [state.isPlaying, state.currentTime, state.duration]);

  return { pluginRuntime, meta };
}
