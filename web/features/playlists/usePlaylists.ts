import { useCallback, useRef } from 'react';
import type { Track } from '@web/contract/models';
import { usePlayer } from '@/shell/PlayerProvider';
import { getBackbone } from '@/app/instance';
import { reportError } from '@/platform/error-bus';

export function usePlaylists() {
  const { state, dispatch } = usePlayer();

  // Guards getPlaylistTracks responses against rapid A→B selection: only the
  // selection the user asked for last may apply its tracks.
  const activeSelectionRef = useRef<number | null>(null);

  // The backbone PlaylistStore owns the list and the per-playlist track cache;
  // the reducer only mirrors it for the existing UI.
  const playlists = getBackbone().playlists;

  const loadPlaylists = useCallback(async () => {
    try {
      const data = await playlists.load();
      dispatch({ type: 'SET_PLAYLISTS', payload: data });
    } catch (err) {
      console.error('Failed to load playlists:', err);
      reportError(err, 'load playlists');
    }
  }, [dispatch, playlists]);

  const handleSelectPlaylist = useCallback(async (playlistId: number | null): Promise<void> => {
    if (playlistId === null) {
      activeSelectionRef.current = null;
      dispatch({ type: 'SET', payload: { activePlaylistId: null } });
    } else {
      activeSelectionRef.current = playlistId;
      dispatch({ type: 'SET', payload: { activePlaylistId: playlistId } });
      try {
        const tracks = await playlists.tracks(playlistId);
        if (activeSelectionRef.current === playlistId) {
          dispatch({ type: 'SET_PLAYLIST_TRACKS', payload: tracks });
        }
      } catch (err) {
        console.error('Failed to load playlist tracks:', err);
      reportError(err, 'load playlist tracks');
      }
    }
    dispatch({ type: 'SET', payload: { view: 'library' } });
  }, [dispatch, playlists]);

  const handleCreatePlaylist = useCallback(async ({ name, description, trackIds }: { name: string; description?: string; trackIds?: number[] }): Promise<void> => {
    try {
      // The client seam resolves to the new row id (number) and rejects on
      // failure — there is no result object to unwrap.
      const playlistId = await playlists.create(name, description ?? null);

      // Combine pendingAddTrack with selected track IDs (deduped) — copy the
      // caller's array, never mutate it in place.
      const allTrackIds = [...(trackIds || [])];
      if (state.pendingAddTrack && !allTrackIds.includes(state.pendingAddTrack.id)) {
        allTrackIds.push(state.pendingAddTrack.id);
      }

      if (allTrackIds.length > 0) {
        await playlists.addTracks(playlistId, allTrackIds);
      }

      await loadPlaylists();
      dispatch({ type: 'SET', payload: { playlistModal: null, pendingAddTrack: null } });
    } catch (err) {
      console.error('Failed to create playlist:', err);
      reportError(err, 'create playlist');
    }
  }, [dispatch, loadPlaylists, state.pendingAddTrack, playlists]);

  const handleRenamePlaylist = useCallback(async ({ name }: { name: string }): Promise<void> => {
    if (state.playlistModal?.playlist) {
      try {
        await playlists.rename(state.playlistModal.playlist.id, name);
        await loadPlaylists();
        dispatch({ type: 'SET', payload: { playlistModal: null } });
      } catch (err) {
        console.error('Failed to rename playlist:', err);
      reportError(err, 'rename playlist');
      }
    }
  }, [dispatch, loadPlaylists, state.playlistModal, playlists]);

  const handleUpdatePlaylistTracks = useCallback(async ({ trackIds }: { trackIds: number[] }, playlistId?: number): Promise<void> => {
    // Use passed playlistId or fall back to modal state
    const pid = playlistId || state.playlistModal?.playlist?.id;
    if (!pid) return;

    try {
      await playlists.setTracks(pid, trackIds);

      // If editing the currently active playlist, refresh displayed tracks
      if (state.activePlaylistId === pid) {
        const tracks = await playlists.tracks(pid);
        dispatch({ type: 'SET_PLAYLIST_TRACKS', payload: tracks });
      }

      await loadPlaylists();
      dispatch({ type: 'SET', payload: { playlistModal: null } });
    } catch (err) {
      console.error('Failed to update playlist tracks:', err);
      reportError(err, 'update playlist tracks');
    }
  }, [dispatch, loadPlaylists, state.playlistModal, state.activePlaylistId, playlists]);

  const handleDeletePlaylist = useCallback(async (playlistId: number): Promise<void> => {
    try {
      await playlists.remove(playlistId);
      if (state.activePlaylistId === playlistId) {
        dispatch({ type: 'SET', payload: { activePlaylistId: null } });
      }
      await loadPlaylists();
    } catch (err) {
      console.error('Failed to delete playlist:', err);
      reportError(err, 'delete playlist');
    }
  }, [dispatch, loadPlaylists, state.activePlaylistId, playlists]);

  const handleAddToPlaylist = useCallback(async (playlistId: number, trackId: number): Promise<void> => {
    try {
      await playlists.addTracks(playlistId, [trackId]);
      if (state.activePlaylistId === playlistId) {
        const tracks = await playlists.tracks(playlistId);
        dispatch({ type: 'SET_PLAYLIST_TRACKS', payload: tracks });
      }
      await loadPlaylists();
    } catch (err) {
      console.error('Failed to add track to playlist:', err);
      reportError(err, 'add track to playlist');
    }
  }, [dispatch, state.activePlaylistId, loadPlaylists, playlists]);

  const handleRemoveFromPlaylist = useCallback(async (trackId: number): Promise<void> => {
    if (state.activePlaylistId === null) return;
    try {
      await playlists.removeTrack(state.activePlaylistId, trackId);
      const tracks = await playlists.tracks(state.activePlaylistId);
      dispatch({ type: 'SET_PLAYLIST_TRACKS', payload: tracks });
      await loadPlaylists();
    } catch (err) {
      console.error('Failed to remove track from playlist:', err);
      reportError(err, 'remove track from playlist');
    }
  }, [dispatch, state.activePlaylistId, loadPlaylists, playlists]);

  const handleOpenCreateForTrack = useCallback((track: Track): void => {
    dispatch({ type: 'SET', payload: { pendingAddTrack: track, playlistModal: { mode: 'create', playlist: null } } });
  }, [dispatch]);

  return {
    loadPlaylists,
    handleSelectPlaylist,
    handleCreatePlaylist,
    handleRenamePlaylist,
    handleDeletePlaylist,
    handleUpdatePlaylistTracks,
    handleAddToPlaylist,
    handleRemoveFromPlaylist,
    handleOpenCreateForTrack,
  };
}
