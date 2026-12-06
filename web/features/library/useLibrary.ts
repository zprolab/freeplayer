import { useCallback, useEffect, useRef } from 'react';
import { usePlayer } from '@/shell/PlayerProvider';
import { applyMonoFont } from '@/utils/fonts';
import { settings } from '@/platform/settings';
import { SETTING_KEYS } from '@/domain/settings/model';
import { getBackbone } from '@/app/instance';
import { reportError } from '@/platform/error-bus';

/**
 * What the import wizard hands back. The modal reports `{ canceled }`; the
 * shell threads the native import counters through this same callback (it
 * refreshes loudness coverage after an import), so extra fields stay allowed
 * rather than being narrowed away at this seam.
 */
export interface ImportCompletion {
  canceled?: unknown;
  imported?: number;
  [key: string]: unknown;
}

export interface UseLibraryResult {
  loadTracks: () => Promise<void>;
  handleImportComplete: (result: ImportCompletion) => Promise<void>;
  handleImportModeChange: (mode: string) => Promise<void>;
  handleDefaultVolumeChange: (volume: number) => Promise<void>;
  handleDefaultVisualizerChange: (mode: string) => Promise<void>;
  handleSidebarCollapsedChange: (collapsed: boolean) => Promise<void>;
  handleResetDatabase: () => Promise<void>;
}

export function useLibrary(): UseLibraryResult {
  const { state, dispatch } = usePlayer();

  // Monotonic id per loadTracks call: a slow stale response must never
  // overwrite a newer one (debounced search racing a sort change).
  const loadSeqRef = useRef(0);

  const loadTracks = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    try {
      const data = await getBackbone().library.load({
        search: state.searchQuery,
        sortBy: state.sortBy,
        sortDir: state.sortDir,
      });
      if (seq !== loadSeqRef.current) return; // stale response — drop it
      dispatch({ type: 'SET_TRACKS', payload: data });
    } catch (err) {
      console.error('Failed to load tracks:', err);
      reportError(err, 'Load library tracks', { method: 'getTracks' });
    }
  }, [state.searchQuery, state.sortBy, state.sortDir, dispatch]);

  const checkSetup = useCallback(async (isCancelled?: () => boolean): Promise<void> => {
    const cancelled = isCancelled || (() => false);
    try {
      // Startup load goes through the backbone: settings, library, playlists and
      // EQ load once, persisted volume/play mode are applied, and the queue is
      // seeded. The reducer then mirrors the snapshot for the legacy UI.
      const snapshot = await getBackbone().start();
      if (cancelled()) return;
      dispatch({
        type: 'SET',
        payload: {
          isSetup: snapshot.setup.setup,
          libraryDir: snapshot.setup.libraryDir ?? '',
          tracks: snapshot.tracks,
          playlists: snapshot.playlists,
        },
      });
      const impMode = await settings.get(SETTING_KEYS.importMode);
      if (impMode && !cancelled()) dispatch({ type: 'SET', payload: { importMode: impMode } });
      // Global persistent volume: restore last-used value; fall back to
      // default_volume (first run), then 0.8 — no jumps on restart.
      const savedVol = await settings.get(SETTING_KEYS.volume);
      const defVol = savedVol != null
        ? savedVol
        : await settings.get(SETTING_KEYS.defaultVolume);
      if (defVol != null && !cancelled()) {
        const vol = parseFloat(String(defVol));
        if (isFinite(vol)) {
          dispatch({ type: 'SET', payload: { defaultVolume: vol, volume: vol } });
        }
      }
      const defVis = await settings.get(SETTING_KEYS.defaultVisualizer);
      if (defVis && !cancelled()) {
        dispatch({ type: 'SET', payload: { defaultVisualizer: defVis, visualizerMode: defVis } });
      }
      // Mono font preference (local fonts only — never fetched from a CDN)
      const monoFont = await settings.get(SETTING_KEYS.monoFont);
      if (monoFont && !cancelled()) applyMonoFont(monoFont);
      // Sidebar collapse state (1 = collapsed)
      const collapsed = await settings.get(SETTING_KEYS.sidebarCollapsed);
      if (collapsed === '1' && !cancelled()) {
        dispatch({ type: 'SET', payload: { sidebarCollapsed: true } });
      }
      // The snapshot already contains the track list; later search/sort changes
      // reload through the same store.
    } catch (err) {
      console.error('Setup check failed:', err);
      reportError(err, 'Start FreePlayer', { method: 'isSetup' });
    } finally {
      if (!cancelled()) dispatch({ type: 'SET', payload: { isLoading: false } });
    }
  }, [dispatch]);

  const debounceRef = useRef<number | null>(null);

  // Debounced search
  useEffect(() => {
    if (!state.isSetup) return;
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      loadTracks();
    }, 250);
    return () => { if (debounceRef.current !== null) window.clearTimeout(debounceRef.current); };
  }, [state.searchQuery, state.isSetup]); // eslint-disable-line react-hooks/exhaustive-deps

  // Initial load and sort changes fire immediately (no debounce)
  useEffect(() => {
    let cancelled = false;
    checkSetup(() => cancelled);
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (state.isSetup) loadTracks();
  }, [state.isSetup, state.sortBy, state.sortDir]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleImportComplete = useCallback(async (result: ImportCompletion): Promise<void> => {
    dispatch({ type: 'SET', payload: { importModalOpen: false } });
    if (result && !result.canceled) {
      await loadTracks();
      const setupResult = await getBackbone().client.invoke('isSetup');
      dispatch({ type: 'SET', payload: { isSetup: setupResult.setup, libraryDir: setupResult.libraryDir || '' } });
    }
  }, [dispatch, loadTracks]);

  const handleImportModeChange = useCallback(async (mode: string): Promise<void> => {
    dispatch({ type: 'SET', payload: { importMode: mode } });
    await settings.set(SETTING_KEYS.importMode, mode);
  }, [dispatch]);

  const handleDefaultVolumeChange = useCallback(async (vol: number): Promise<void> => {
    dispatch({ type: 'SET', payload: { defaultVolume: vol } });
    await settings.set(SETTING_KEYS.defaultVolume, String(vol));
  }, [dispatch]);

  const handleDefaultVisualizerChange = useCallback(async (mode: string): Promise<void> => {
    dispatch({ type: 'SET', payload: { defaultVisualizer: mode } });
    await settings.set(SETTING_KEYS.defaultVisualizer, mode);
  }, [dispatch]);

  const handleSidebarCollapsedChange = useCallback(async (collapsed: boolean): Promise<void> => {
    dispatch({ type: 'SET', payload: { sidebarCollapsed: collapsed } });
    await settings.set(SETTING_KEYS.sidebarCollapsed, collapsed ? '1' : '0');
  }, [dispatch]);

  const handleResetDatabase = useCallback(async (): Promise<void> => {
    dispatch({ type: 'SET', payload: {
      tracks: [], currentTrack: null, isPlaying: false, queue: [], queueIndex: -1,
      shuffledQueue: [], playMode: 'sequential', volume: 0.8, currentTime: 0, duration: 0,
      eqEnabled: false, visualizerMode: 'waveform',
      libraryDir: '', isSetup: false, importMode: 'copy', defaultVolume: 0.8,
      defaultVisualizer: 'waveform', autoFetchMeta: false,
      playlists: [], activePlaylistId: null, playlistTracks: [],
    }});
  }, [dispatch]);

  return {
    loadTracks,
    handleImportComplete,
    handleImportModeChange,
    handleDefaultVolumeChange,
    handleDefaultVisualizerChange,
    handleSidebarCollapsedChange,
    handleResetDatabase,
  };
}
