// Stable, memoised shell actions: the dispatch wrappers, the dialog open/close
// callbacks and the handlers wrapped with the loudness-coverage refreshes.
// Extracted verbatim from App.tsx; the dependency arrays are unchanged, so the
// identities that MainContent's memo() compares are preserved.
import { getBackbone } from '@/app/instance';
import { useCallback } from 'react';
import type { Dispatch } from 'react';
import type { SidebarPlaylist } from '@/ui/shell/Sidebar';
import type { ImportCompletion } from '@/features/metadata/ui/ImportModal';
import type { PlayerAction } from '@/shell/PlayerProvider';

/** The slice of useDynamicVolume the shell actions refresh after mutations. */
interface LoudnessRefresher {
  refreshStatus: () => void;
  onTracksImported: () => void;
}

export interface UseShellActionsInput {
  dispatch: Dispatch<PlayerAction>;
  activePlaylistId: number | null;
  sortBy: string;
  sortDir: 'ASC' | 'DESC';
  sidebarCollapsed: boolean;
  loadTracks: () => Promise<void>;
  handleSelectPlaylist: (playlistId: number | null) => Promise<void>;
  handleSidebarCollapsedChange: (collapsed: boolean) => Promise<void>;
  handleImportComplete: (result: ImportCompletion) => Promise<void>;
  handleResetDatabase: () => Promise<void>;
  clearPlaybackError: () => void;
  dynamicVolume: LoudnessRefresher;
}

export interface ShellActions {
  navigate: (view: string) => void;
  openImport: () => void;
  closeImport: () => void;
  closePlaylistModal: () => void;
  openCreatePlaylist: () => void;
  openRenamePlaylist: (playlist: SidebarPlaylist) => void;
  openEditPlaylist: (playlist: SidebarPlaylist) => void;
  toggleSidebar: () => void;
  onTracksChanged: () => void;
  handleImportCompleteWithLoudness: (result: ImportCompletion) => Promise<void>;
  handleResetDatabaseWithLoudness: () => Promise<void>;
  onSort: (column: string) => void;
  onLibraryDirChange: (dir: string) => void;
  onPlayModeChange: (mode: string) => void;
  dismissPlaybackError: () => void;
}

export function useShellActions({
  dispatch, activePlaylistId, sortBy, sortDir, sidebarCollapsed,
  loadTracks, handleSelectPlaylist, handleSidebarCollapsedChange,
  handleImportComplete, handleResetDatabase, clearPlaybackError, dynamicVolume,
}: UseShellActionsInput): ShellActions {
  const navigate = useCallback((view: string) => dispatch({ type: 'SET', payload: { view } }), [dispatch]);
  const openImport = useCallback(() => dispatch({ type: 'SET', payload: { importModalOpen: true } }), [dispatch]);
  const closeImport = useCallback(() => dispatch({ type: 'SET', payload: { importModalOpen: false } }), [dispatch]);
  const closePlaylistModal = useCallback(() => dispatch({ type: 'SET', payload: { playlistModal: null, pendingAddTrack: null } }), [dispatch]);
  const openCreatePlaylist = useCallback(() => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'create', playlist: null } } }), [dispatch]);
  const openRenamePlaylist = useCallback((playlist: SidebarPlaylist) => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'rename', playlist } } }), [dispatch]);
  const openEditPlaylist = useCallback((playlist: SidebarPlaylist) => dispatch({ type: 'SET', payload: { playlistModal: { mode: 'edit', playlist } } }), [dispatch]);
  const toggleSidebar = useCallback(
    () => handleSidebarCollapsedChange(!sidebarCollapsed),
    [handleSidebarCollapsedChange, sidebarCollapsed],
  );

  const onTracksChanged = useCallback(() => {
    if (activePlaylistId === null) loadTracks();
    else handleSelectPlaylist(activePlaylistId);
    // Deletions change the loudness coverage counters the Settings page shows.
    dynamicVolume.refreshStatus();
  }, [activePlaylistId, loadTracks, handleSelectPlaylist, dynamicVolume.refreshStatus]);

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
    if (sortBy === column) {
      dispatch({ type: 'SET', payload: { sortDir: sortDir === 'ASC' ? 'DESC' : 'ASC' } });
    } else {
      dispatch({ type: 'SET', payload: { sortBy: column, sortDir: (column === 'title' || column === 'artist') ? 'ASC' : 'DESC' } });
    }
  }, [dispatch, sortBy, sortDir]);

  const onLibraryDirChange = useCallback((dir: string) => {
    dispatch({ type: 'SET', payload: { libraryDir: dir } });
    // The library changed — drop stale tracks so the list reflects the new
    // directory instead of erroring on play.
    dispatch({ type: 'SET', payload: { tracks: [], currentTrack: null, queue: [], queueIndex: -1 } });
    loadTracks();
  }, [dispatch, loadTracks]);

  const onPlayModeChange = useCallback((mode: string) => {
    // Single write point: the backbone updates the QueueStore AND persists
    // play_mode; the reducer only carries the UI mirror.
    dispatch({ type: 'SET_PLAY_MODE', payload: mode });
    void getBackbone().setPlayMode(mode as 'sequential' | 'repeat-one' | 'shuffle').catch((err: unknown) => {
      console.error('Failed to persist play mode:', err);
    });
  }, [dispatch]);

  const dismissPlaybackError = useCallback(() => {
    // The banner is derived from Backbone.player, so dismissal clears the
    // store error (and the reducer mirror) instead of only the UI copy.
    clearPlaybackError();
  }, [clearPlaybackError]);

  return {
    navigate,
    openImport,
    closeImport,
    closePlaylistModal,
    openCreatePlaylist,
    openRenamePlaylist,
    openEditPlaylist,
    toggleSidebar,
    onTracksChanged,
    handleImportCompleteWithLoudness,
    handleResetDatabaseWithLoudness,
    onSort,
    onLibraryDirChange,
    onPlayModeChange,
    dismissPlaybackError,
  };
}
