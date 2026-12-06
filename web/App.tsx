import { getBackbone } from '@/app/instance';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Sidebar from '@/ui/shell/Sidebar';
import type { SidebarPlaylist } from '@/ui/shell/Sidebar';
import PlayerBar from '@/features/playback/ui/PlayerBar';
import PlaybackErrorNotice from '@/features/playback/ui/PlaybackErrorNotice';
import MobileTabBar from '@/ui/shell/MobileTabBar';
import ImportModal, { type ImportCompletion } from '@/features/metadata/ui/ImportModal';
import PlaylistModal from '@/features/playlists/ui/PlaylistModal';
import EqWindow from '@/features/playback/ui/EqWindow';
import { AppLoading } from '@/shell/AppStates';
import MainContent from '@/shell/MainContent';
import type {
  MainContentLoudnessProps, MainContentPlayerProps, MainContentSettingsProps,
} from '@/shell/MainContent';
import { usePlayer, VIEWS } from '@/shell/PlayerProvider';
import type { PluginRuntime } from '@/features/plugins/ui/PluginPage';
import type { MetadataTrack } from '@/plugins/metadataRegistry';
import { isOverlayOpen } from '@/ui/overlay-stack';
import { usePlayback } from '@/features/playback/usePlayback';
import { useLibrary } from '@/features/library/useLibrary';
import { sortTracks } from '@/features/library/store';
import { usePlaylists } from '@/features/playlists/usePlaylists';
import { useAutoMeta, type AutoMetaRegistry } from '@/features/metadata/useAutoMeta';
import type { MetaTrack } from '@/features/metadata/metaPersistence';
import { useVisualizerQuality } from '@/features/preferences/useVisualizerQuality';
import { audioEngine } from '@/features/playback/audio';
import { getPlaybackEngine } from '@/app/playback-engine';
import { useDynamicVolume } from '@/features/playback/useDynamicVolume';
import { createRegistry } from '@/plugins/registry';
import { createMetadataRegistry } from '@/plugins/metadataRegistry';
import { BUILTIN_PLUGINS } from '@/plugins/builtin/index';
import diagnosticsManifest from '@/plugins/builtin/diagnostics/manifest.json';
import * as diagnosticsMain from '@/plugins/builtin/diagnostics/main';
import { createLoader } from '@/plugins/loader';
import { createPluginApi, projectPlayerState, projectPlayerTrack } from '@/plugins/api';
import { createEventBus, type EventBus } from '@/plugins/hooks';
import { IconButton } from '@/ui/components/index';
import * as client from '@/core/client';
import { KEYS, readPluginSetting, writePluginSetting } from '@/core/settings';
import { parseEqState } from '@/contract/guards';
import type { EqState, Track } from '@web/contract/models';

declare global {
  interface Window {
    /** Native menu-bar actions are evaluated into the page as JS. */
    __freeplayerMenuAction?: (action: string) => void;
  }
}

/** State the plugin bridge dereferences lazily on every call. */
interface PluginBridgeHost {
  state: ReturnType<typeof usePlayer>['state'];
  togglePlayPause: () => void;
  handleNext: () => void;
  handlePrev: () => void;
  handleSeek: (time: number) => void;
  handleVolumeChange: (volume: number) => void;
  audioRef: ReturnType<typeof usePlayer>['audioRef'];
}

/** Player/audio/events surface handed to the plugin runtime. */
interface PluginLiveBridge {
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

// Plugin runtime singleton: registry + metadata registry assembled lazily on
// first use. The player/audio/events deps it receives are a STABLE live object
// built by App (below): every method dereferences the current refs when called,
// so a plugin activated minutes later still acts on live playback state and
// handlers without the runtime being rebuilt.
let pluginRuntime: PluginRuntime | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A plugin-emitted track object: only a numeric id is required to adopt it. */
function isTrackLike(value: unknown): value is Track {
  return isRecord(value) && typeof value['id'] === 'number';
}

/** Equalizer state from the bridge, tolerating a malformed payload. */
function eqStateOrNull(value: unknown): EqState | null {
  try {
    return parseEqState(value);
  } catch {
    return null;
  }
}

/** The auto-fetch hook's structural track subset widened to the metadata
 *  registry's row shape; only tracks with a usable id reach the providers. */
function metadataTrackOf(track: MetaTrack): MetadataTrack | null {
  const id = track.id;
  if (typeof id !== 'number') return null;
  return { ...track, id };
}

// createPluginApi scopes plugin settings to `<pluginId>.<settingKey>` before
// they reach the app adapter. Plugin ids are validated as
// [a-z0-9][a-z0-9-]{1,63} (no dots), so the first dot is the boundary.
function splitPluginSettingKey(scopedKey: string): [string, string] {
  const dot = scopedKey.indexOf('.');
  if (dot < 0) return [scopedKey, ''];
  return [scopedKey.slice(0, dot), scopedKey.slice(dot + 1)];
}

async function getPluginRuntime(liveBridge: PluginLiveBridge): Promise<PluginRuntime> {
  if (pluginRuntime) return pluginRuntime;
  const loader = createLoader({
    readFile: (pluginId: string, relPath: string) => client.plugins.readFile(pluginId, relPath),
    importUrl: (url: string) => import(/* @vite-ignore */ url),
    createApi: (pluginId: string) => createPluginApi(pluginId, [], {
      bridge: {
        http: {
          getJson: (url: string) => client.http.getJson(url),
          getBase64: (url: string) => client.http.getBase64(url),
        },
        stats: {
          query: (params: unknown) => getBackbone().stats.query(params as Record<string, unknown>),
        },
        metadata: {
          getTrackInfo: (id: number) => client.library.track(id),
          getLyrics: (id: number) => client.lyrics.get(id).then((r) => (r ? (isRecord(r) ? r['content'] : undefined) : r)),
          getCover: (id: number) => client.library.track(id).then((t) => {
            if (!isRecord(t)) return null;
            // The native getter tolerates the legacy null path (no "no cover"
            // sentinel), so the value is passed through unchanged.
            return client.lyrics.getCover(t['cover_path'] as string);
          }),
          saveLyrics: (id: number, content: string) => client.lyrics.save(id, content),
          saveCover: (id: number, base64: string) => client.lyrics.saveCover(id, base64),
          updateTrack: (id: number, fields: Record<string, unknown>) => client.tracks.update({ id, ...fields }),
          removeLyrics: (id: number) => client.lyrics.remove(id),
        },
      },
      player: liveBridge.player,
      audio: liveBridge.audio,
      events: liveBridge.events,
      settings: {
        get: (key: string) => client.settings.get(key),
        set: (key: string, value: unknown) => client.settings.set(key, value),
      },
      pluginSettings: {
        // The plugin settings codec (core/settings.js) is the only place that
        // encodes/decodes a plugin setting — the page and plugins therefore
        // agree on types and strings arrive unquoted.
        get: (scopedKey: string) => {
          const [id, key] = splitPluginSettingKey(scopedKey);
          return readPluginSetting(id, key, undefined);
        },
        set: (scopedKey: string, value: unknown) => {
          const [id, key] = splitPluginSettingKey(scopedKey);
          return writePluginSetting(id, key, value);
        },
      },
      log: (id: string, level: string, msg: string) => { console.warn(`[plugin:${id}]`, level, msg); client.diagnostics.log(id, level, msg); },
    }),
    onDenied: (pluginId: string, key: string) => console.warn(`[plugin:${pluginId}] permission denied: ${key}`),
  });
  const registry = createRegistry({
    listPlugins: () => client.plugins.list(),
    readFile: (pluginId: string, relPath: string) => client.plugins.readFile(pluginId, relPath),
    loader,
    log: (id: string, level: string, msg: string) => { console.warn(`[plugin:${id}]`, level, msg); client.diagnostics.log(id, level, msg); },
    getSetting: (k: string) => client.settings.get(k),
    setSetting: (data: { key: string; value: unknown }) => client.settings.set(data.key, data.value),
    uninstallPlugin: (id: string) => client.plugins.uninstall(id),
  });
  for (const b of BUILTIN_PLUGINS) registry.registerBuiltin(b);
  registry.registerBuiltin({ id: 'diagnostics-log', manifestRaw: diagnosticsManifest, builtin: true, module: diagnosticsMain });
  await registry.discover();
  await registry.restoreState();
  const meta = createMetadataRegistry({
    registry,
    getSetting: (k: string) => client.settings.get(k),
    saveLyrics: (trackId: number, content: string) => client.lyrics.save(trackId, content),
    saveCover: (trackId: number, base64: string) => client.lyrics.saveCover(trackId, base64),
    updateTrack: (id: number, fields: Record<string, unknown>) => client.tracks.update({ id, ...fields }),
  });
  pluginRuntime = { registry, meta };
  return pluginRuntime;
}

export default function App() {
  const { state, dispatch, audioRef } = usePlayer();
  const {
    togglePlayPause, handleNext, handlePrev,
    handleSeek, handleVolumeChange, playTrackFromList, clearPlaybackError,
  } = usePlayback();
  const {
    handleImportComplete, handleImportModeChange,
    handleDefaultVolumeChange, handleDefaultVisualizerChange,
    handleResetDatabase, handleSidebarCollapsedChange, loadTracks,
  } = useLibrary();
  // Dynamic volume: settings, per-track measurement sweep and coverage. The
  // player computes the actual gain (see the effect below); this hook owns the
  // preference and the background analysis.
  const dynamicVolume = useDynamicVolume();
  const {
    handleSelectPlaylist, handleCreatePlaylist, handleRenamePlaylist, handleDeletePlaylist,
    handleUpdatePlaylistTracks, loadPlaylists,
    handleAddToPlaylist, handleRemoveFromPlaylist, handleOpenCreateForTrack,
  } = usePlaylists();

  const [pluginRuntime, setPluginRuntime] = useState<PluginRuntime | null>(null);
  const [eqPanelOpen, setEqPanelOpen] = useState<boolean>(false);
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

  // Analysis quality is surfaced both in Settings and inline on the visualizer;
  // one hook instance means both read and write the same live value.
  const {
    tier: visualizerQualityTier,
    changeQuality: changeVisualizerQuality,
    tiers: visualizerQualityTiers,
  } = useVisualizerQuality();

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
        const rt = await getPluginRuntime(liveBridge);
        if (cancelled) return;
        setPluginRuntime(rt);
        rt.registry.subscribe('trackChanged', (track) => {
          // App stays the source of truth for playback: only adopt a
          // plugin-emitted track change when it names a different track.
          if (isTrackLike(track) && track.id !== stateRef.current.currentTrack?.id) {
            dispatch({ type: 'SET_CURRENT_TRACK', payload: track });
          }
        });
      } catch (err: unknown) {
        console.warn('Plugin runtime init failed:', err instanceof Error ? err.message : err);
      }
    })();
    return () => { cancelled = true; };
  }, [liveBridge, dispatch]);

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

  // macOS menu bar: the native menu runs JS in the page
  // (`try { window.__freeplayerMenuAction('view-stats') }`, AppDelegate.swift),
  // so this window slot is the actual native -> renderer channel, not an
  // internal relay. It has to stay a global.
  useEffect(() => {
    const actionRef: Record<string, (() => void) | undefined> = {
      playpause: togglePlayPause,
      next: handleNext,
      prev: handlePrev,
      import: () => dispatch({ type: 'SET', payload: { importModalOpen: true } }),
      'view-library': () => dispatch({ type: 'SET', payload: { view: VIEWS.LIBRARY } }),
      'view-now-playing': () => dispatch({ type: 'SET', payload: { view: VIEWS.NOW_PLAYING } }),
      'view-stats': () => dispatch({ type: 'SET', payload: { view: VIEWS.STATS } }),
      'view-plugins': () => dispatch({ type: 'SET', payload: { view: VIEWS.PLUGINS } }),
      'view-settings': () => dispatch({ type: 'SET', payload: { view: VIEWS.SETTINGS } }),
      'open-eq': () => client.equalizer.open(),
    };
    window.__freeplayerMenuAction = (action: string) => {
      actionRef[action]?.();
    };
    return () => { delete window.__freeplayerMenuAction; };
  }, [togglePlayPause, handleNext, handlePrev, dispatch]);

  // Load playlists on mount
  useEffect(() => {
    loadPlaylists();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard shortcuts
  const dialogOpen = Boolean(state.importModalOpen || state.playlistModal || eqPanelOpen);
  useEffect(() => {
    const MODES = ['waveform', 'spectrogram', 'off'];
    const onKey = (e: KeyboardEvent) => {
      // A dialog owns the keyboard while it is open. Focus usually sits inside
      // it (the Modal traps it), but the shortcut listener is on window, so
      // Space/V would otherwise toggle playback BEHIND the dialog.
      if (dialogOpen || isOverlayOpen()) return;
      // Don't hijack keys aimed at a control: Space on a focused SELECT opens
      // the dropdown (and used to also toggle playback), on a BUTTON it
      // activates the button. Editable content is excluded too.
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON'
          || target.isContentEditable) return;
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if (e.key === 'v' || e.key === 'V') {
        const prev = state.visualizerMode;
        if (e.shiftKey) {
          const idx = MODES.indexOf(prev);
          dispatch({ type: 'SET', payload: { visualizerMode: MODES[(idx + 1) % MODES.length] } });
        } else {
          dispatch({ type: 'SET', payload: { visualizerMode: prev === 'off' ? 'waveform' : 'off' } });
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dispatch, togglePlayPause, state.visualizerMode, dialogOpen]);


  // Equalizer: init from DB once, apply live curve changes
  const eqHandlerRef = useRef<(eqState: EqState | null) => void>(() => {});
  eqHandlerRef.current = (eqState) => {
    if (!eqState) return;
    audioEngine.applyEq(eqState.gains, eqState.enabled);
    dispatch({ type: 'SET', payload: { eqEnabled: eqState.enabled } });
  };

  useEffect(() => {
    client.equalizer.getState().then((raw) => {
      const eqState = eqStateOrNull(raw);
      if (eqState) {
        audioEngine.applyEq(eqState.gains, eqState.enabled);
        dispatch({ type: 'SET', payload: { eqEnabled: eqState.enabled } });
      }
      }).catch((err: unknown) => console.warn('Failed to load EQ state:', err));
    // dispatch comes from useReducer, so its identity is stable and listing it
    // cannot retrigger the effect.
  }, [dispatch]);

  useEffect(() => {
    return client.equalizer.onChange((raw) => eqHandlerRef.current(eqStateOrNull(raw)));
  }, []);

  // Dynamic volume → playback. The engine holds the settings and computes the
  // gain from the row; re-running on track-field changes is what applies a
  // measurement that landed while the track was already playing (the row object
  // is replaced by SET_TRACK_FIELDS).
  useEffect(() => {
    const engine = getPlaybackEngine();
    engine.setNormalization({
      enabled: dynamicVolume.enabled,
      targetDb: dynamicVolume.targetDb,
    });
    engine.refreshGain(state.currentTrack ?? undefined);
  }, [dynamicVolume.enabled, dynamicVolume.targetDb, state.currentTrack]);

  // Appearance: Classic / Unified layout (defaults to Unified). Settings writes
// broadcast `fp-appearance-changed` so the switch applies without a restart.
useEffect(() => {
    const applyAppearance = () => {
      client.settings.get(KEYS.uiMode)
        .then((mode) => {
          // missing setting → Unified (the current look)
          document.documentElement.classList.toggle('ui-mode-unified', mode !== 'classic');
        })
        .catch(() => {});
    };
    applyAppearance();
    window.addEventListener('fp-appearance-changed', applyAppearance);
    return () => window.removeEventListener('fp-appearance-changed', applyAppearance);
  }, []);

  const displayedTracks = useMemo<Track[]>(() => {
    if (state.activePlaylistId === null) return state.tracks;
    // The playlist view cannot ask the host to sort — getPlaylistTracks takes no
    // sort parameters — so it uses the shared comparator that mirrors the host's
    // semantics (see features/library/store.js).
    return sortTracks(state.playlistTracks, state.sortBy, state.sortDir);
    // state.tracks is a deps prerequisite: loadTracks replaces it on startup
    // while the other deps stay identical, and without it the memo would
    // freeze at the initial [] and show an empty library forever.
  }, [state.tracks, state.activePlaylistId, state.playlistTracks, state.sortBy, state.sortDir]);

  // ── Stable props for MainContent ─────────────────────────────────────────
  // App re-renders on every timeupdate (~4/s while playing), and every inline
  // handler became a new function identity on each of those renders. memo()
  // inside Library compares props identity, so `onSort`/`onTracksChanged`
  // changing meant the whole track table re-rendered for a clock tick. These
  // callbacks are what the memo needs to stay effective; the grouped objects
  // below keep the shape MainContent already expects.
  const navigate = useCallback((view: string) => dispatch({ type: 'SET', payload: { view } }), [dispatch]);
  const openImport = useCallback(() => dispatch({ type: 'SET', payload: { importModalOpen: true } }), [dispatch]);
  const closeImport = useCallback(() => dispatch({ type: 'SET', payload: { importModalOpen: false } }), [dispatch]);
  const closePlaylistModal = useCallback(() => dispatch({ type: 'SET', payload: { playlistModal: null, pendingAddTrack: null } }), [dispatch]);
  const openCreatePlaylist = useCallback(() => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'create', playlist: null } } }), [dispatch]);
  const openRenamePlaylist = useCallback((playlist: SidebarPlaylist) => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'rename', playlist } } }), [dispatch]);
  const openEditPlaylist = useCallback((playlist: SidebarPlaylist) => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'edit', playlist } } }), [dispatch]);
  const toggleSidebar = useCallback(
    () => handleSidebarCollapsedChange(!state.sidebarCollapsed),
    [handleSidebarCollapsedChange, state.sidebarCollapsed],
  );

  const onTracksChanged = useCallback(() => {
    if (state.activePlaylistId === null) loadTracks();
    else handleSelectPlaylist(state.activePlaylistId);
    // Deletions change the loudness coverage counters the Settings page shows.
    dynamicVolume.refreshStatus();
  }, [state.activePlaylistId, loadTracks, handleSelectPlaylist, dynamicVolume.refreshStatus]);

  // Importing adds rows that have no measurement yet. The sweep is only worth
  // starting when the feature is on (useDynamicVolume checks that); without
  // this, a freshly imported album would wait for the Settings page.
  const handleImportCompleteWithLoudness = useCallback(async (result: ImportCompletion) => {
    await handleImportComplete(result);
    dynamicVolume.onTracksImported();
    // New rows change the counters even when the feature is off (the Settings
    // page can be opened before it was ever enabled).
    dynamicVolume.refreshStatus();
  }, [handleImportComplete, dynamicVolume.onTracksImported, dynamicVolume.refreshStatus]);

  const handleResetDatabaseWithLoudness = useCallback(async () => {
    await handleResetDatabase();
    dynamicVolume.refreshStatus();
  }, [handleResetDatabase, dynamicVolume.refreshStatus]);

  const onSort = useCallback((column: string) => {
    // Same column toggles direction; a new column starts at its natural order.
    if (state.sortBy === column) {
      dispatch({ type: 'SET', payload: { sortDir: state.sortDir === 'ASC' ? 'DESC' : 'ASC' } });
    } else {
      dispatch({ type: 'SET', payload: { sortBy: column, sortDir: (column === 'title' || column === 'artist') ? 'ASC' : 'DESC' } });
    }
  }, [dispatch, state.sortBy, state.sortDir]);

  const onLibraryDirChange = useCallback((dir: string) => {
    dispatch({ type: 'SET', payload: { libraryDir: dir } });
    // The library changed — drop stale tracks so the list reflects the new
    // directory instead of erroring on play.
    dispatch({ type: 'SET', payload: { tracks: [], currentTrack: null, queue: [], queueIndex: -1 } });
    loadTracks();
  }, [dispatch, loadTracks]);

  const onPlayModeChange = useCallback((mode: string) => {
    // The backbone QueueStore seeds the shuffle order itself when the mode
    // changes; the reducer only carries the UI mirror.
    dispatch({ type: 'SET_PLAY_MODE', payload: mode });
  }, [dispatch]);

  const dismissPlaybackError = useCallback(() => {
    // The banner is derived from Backbone.player, so dismissal clears the
    // store error (and the reducer mirror) instead of only the UI copy.
    clearPlaybackError();
  }, [clearPlaybackError]);

  const openEq = useCallback(() => {
    // iOS is a single-window app: the EQ renders in a sheet instead of a native
    // window (openEq is a no-op there).
    client.shell.platform()
      .then((p) => (p === 'ios' ? setEqPanelOpen(true) : client.equalizer.open()))
      .catch(() => client.equalizer.open());
  }, []);

  const playerProps = useMemo<MainContentPlayerProps>(() => ({
    onTogglePlay: togglePlayPause,
    onNext: handleNext,
    onPrev: handlePrev,
    onSeek: handleSeek,
    playTrackFromList,
    // The engine's current element. After an output recovery it swaps the
    // element and dispatches SET_AUDIO_ELEMENT, which is what re-renders this
    // memo with the replacement (audioRef alone is stable, so it would keep
    // handing the visualiser the dead one).
    audioElement: state.audioElement || audioRef.current,
  }), [togglePlayPause, handleNext, handlePrev, handleSeek, playTrackFromList, audioRef, state.audioElement]);

  const libraryProps = useMemo(() => ({ onTracksChanged, onSort }), [onTracksChanged, onSort]);

  // The Settings page and Now Playing render the same live object, so the
  // toggle, the slider and the per-track readout cannot disagree.
  const loudnessProps = useMemo<MainContentLoudnessProps>(() => ({
    loaded: dynamicVolume.loaded,
    enabled: dynamicVolume.enabled,
    targetDb: dynamicVolume.targetDb,
    status: dynamicVolume.status,
    percent: dynamicVolume.percent,
    analyzing: dynamicVolume.analyzing,
    error: dynamicVolume.error,
    onChangeEnabled: dynamicVolume.changeEnabled,
    onChangeTarget: dynamicVolume.changeTarget,
    onScanNow: dynamicVolume.scanNow,
  }), [
    dynamicVolume.loaded, dynamicVolume.enabled, dynamicVolume.targetDb,
    dynamicVolume.status, dynamicVolume.percent, dynamicVolume.analyzing,
    dynamicVolume.error, dynamicVolume.changeEnabled, dynamicVolume.changeTarget,
    dynamicVolume.scanNow,
  ]);

  const settingsProps = useMemo<MainContentSettingsProps>(() => ({
    onImportModeChange: handleImportModeChange,
    onLibraryDirChange,
    onDefaultVolumeChange: handleDefaultVolumeChange,
    onDefaultVisualizerChange: handleDefaultVisualizerChange,
    qualityTier: visualizerQualityTier,
    qualityTiers: visualizerQualityTiers,
    onQualityChange: changeVisualizerQuality,
    onResetDatabase: handleResetDatabaseWithLoudness,
    loudness: loudnessProps,
  }), [
    handleImportModeChange, onLibraryDirChange, handleDefaultVolumeChange,
    handleDefaultVisualizerChange, visualizerQualityTier, visualizerQualityTiers,
    changeVisualizerQuality, handleResetDatabaseWithLoudness, loudnessProps,
  ]);

  const playlistsProps = useMemo(() => ({
    onAddToPlaylist: handleAddToPlaylist,
    onRemoveFromPlaylist: handleRemoveFromPlaylist,
    onCreatePlaylistForTrack: handleOpenCreateForTrack,
    onSelectPlaylist: handleSelectPlaylist,
  }), [handleAddToPlaylist, handleRemoveFromPlaylist, handleOpenCreateForTrack, handleSelectPlaylist]);

  const pluginsProps = useMemo(() => ({ runtime: pluginRuntime, meta }), [pluginRuntime, meta]);

  const playlistModalMode = state.playlistModal?.mode;
  const playlistSubmit = useMemo(() => {
    if (playlistModalMode === 'create') return handleCreatePlaylist;
    if (playlistModalMode === 'rename') return handleRenamePlaylist;
    return handleUpdatePlaylistTracks;
  }, [playlistModalMode, handleCreatePlaylist, handleRenamePlaylist, handleUpdatePlaylistTracks]);

  if (state.isLoading) {
    return <AppLoading />;
  }

  return (
    <div className={`app${state.sidebarCollapsed ? ' app--sidebar-collapsed' : ''}`}>
      <Sidebar
        currentView={state.view}
        onNavigate={navigate}
        trackCount={state.tracks.length}
        onImport={openImport}
        playlists={state.playlists}
        activePlaylistId={state.activePlaylistId}
        onSelectPlaylist={handleSelectPlaylist}
        onCreatePlaylist={openCreatePlaylist}
        onRenamePlaylist={openRenamePlaylist}
        onEditPlaylist={openEditPlaylist}
        onDeletePlaylist={handleDeletePlaylist}
        collapsed={state.sidebarCollapsed}
        onToggleCollapse={toggleSidebar}
      />
      <MainContent
        state={state}
        dispatch={dispatch}
        displayedTracks={displayedTracks}
        player={playerProps}
        library={libraryProps}
        settings={settingsProps}
        playlists={playlistsProps}
        plugins={pluginsProps}
      />

      <PlayerBar
        currentTrack={state.currentTrack}
        isPlaying={state.isPlaying}
        currentTime={state.currentTime}
        duration={state.duration}
        onTogglePlay={togglePlayPause}
        onNext={handleNext}
        onPrev={handlePrev}
        onSeek={handleSeek}
        volume={state.volume}
        onVolumeChange={handleVolumeChange}
        playMode={state.playMode}
        onPlayModeChange={onPlayModeChange}
        eqEnabled={state.eqEnabled}
        onOpenEq={openEq}
      />

      {/* Playback failures (missing file / undecodable codec) used to be
          console-only while the UI kept pretending to play. The reducer owns
          the error; this banner is the visible half and sits above PlayerBar. */}
      <PlaybackErrorNotice
        error={state.playbackError}
        onDismiss={dismissPlaybackError}
      />

      <MobileTabBar
        currentView={state.view}
        onNavigate={navigate}
      />

      {state.importModalOpen && (
        <ImportModal
          onClose={closeImport}
          onComplete={handleImportCompleteWithLoudness}
          importMode={state.importMode}
        />
      )}

      {state.playlistModal && (
        <PlaylistModal
          mode={state.playlistModal.mode}
          playlist={state.playlistModal.playlist}
          allTracks={state.tracks}
          onClose={closePlaylistModal}
          onSubmit={playlistSubmit}
        />
      )}

      {eqPanelOpen && (
        <div className="eq-overlay" onClick={() => setEqPanelOpen(false)}>
          <div className="eq-sheet" onClick={(e) => e.stopPropagation()}>
            <IconButton size="lg" className="eq-sheet-close" label="Close equalizer" onClick={() => setEqPanelOpen(false)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </IconButton>
            <EqWindow />
          </div>
        </div>
      )}
    </div>
  );
}
