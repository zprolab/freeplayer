import { useEffect, useMemo } from 'react';
import Sidebar from '@/ui/navigation/Sidebar';
import PlayerBar from '@/features/playback/ui/PlayerBar';
import PlaybackErrorNotice from '@/features/playback/ui/PlaybackErrorNotice';
import MobileTabBar from '@/ui/navigation/MobileTabBar';
import ImportModal from '@/features/metadata/ui/ImportModal';
import PlaylistModal from '@/features/playlists/ui/PlaylistModal';
import EqWindow from '@/features/playback/ui/EqWindow';
import { AppLoading } from '@/shell/AppStates';
import ErrorSurface from '@/shell/ErrorSurface';
import MainContent from '@/shell/MainContent';
import { usePlayer } from '@/shell/PlayerProvider';
import { usePlayback } from '@/features/playback/usePlayback';
import { useLibrary } from '@/features/library/useLibrary';
import { usePlaylists } from '@/features/playlists/usePlaylists';
import { useDynamicVolume } from '@/features/playback/useDynamicVolume';
import { useDynamicVolumePlayback } from '@/features/playback/useDynamicVolumePlayback';
import { useVisualizerQuality } from '@/features/preferences/useVisualizerQuality';
import { usePluginRuntime } from '@/features/plugins/usePluginRuntime';
import { splitPluginSettingKey, type PluginSettingsPort } from '@/features/plugins/pluginRuntime';
import { useEqualizer } from '@/features/playback/useEqualizer';
import { useGlobalShortcuts } from '@/features/shortcuts/useGlobalShortcuts';
import { useNativeMenuActions } from '@/features/shortcuts/useNativeMenuActions';
import { useAppearance } from '@/features/appearance/useAppearance';
import { useShellActions } from '@/shell/useShellActions';
import { useMainContentProps } from '@/shell/useMainContentProps';
import { IconButton } from '@/ui/components/index';
import { readPluginSetting, writePluginSetting } from '@/domain/settings/plugin';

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
  // player computes the actual gain (see the engine); this hook owns the
  // preference and the background analysis.
  const dynamicVolume = useDynamicVolume();
  const {
    handleSelectPlaylist, handleCreatePlaylist, handleRenamePlaylist, handleDeletePlaylist,
    handleUpdatePlaylistTracks, loadPlaylists,
    handleAddToPlaylist, handleRemoveFromPlaylist, handleOpenCreateForTrack,
  } = usePlaylists();

  // Plugin settings codec boundary: createPluginApi scopes plugin settings to
  // `<pluginId>.<settingKey>` before they reach the app adapter. Plugin ids are
  // validated as [a-z0-9][a-z0-9-]{1,63} (no dots), so the first dot is the
  // boundary; the runtime module owns the rest of the wiring.
  const pluginSettings = useMemo<PluginSettingsPort>(() => ({
    get: (scopedKey: string) => {
      const [id, key] = splitPluginSettingKey(scopedKey);
      return readPluginSetting(id, key, undefined);
    },
    set: (scopedKey: string, value: unknown) => {
      const [id, key] = splitPluginSettingKey(scopedKey);
      return writePluginSetting(id, key, value);
    },
  }), []);

  const { pluginRuntime, meta } = usePluginRuntime({
    state, audioRef, dispatch,
    togglePlayPause, handleNext, handlePrev, handleSeek, handleVolumeChange,
    pluginSettings,
  });

  // Analysis quality is surfaced both in Settings and inline on the visualizer;
  // one hook instance means both read and write the same live value.
  const {
    tier: visualizerQualityTier,
    changeQuality: changeVisualizerQuality,
    tiers: visualizerQualityTiers,
  } = useVisualizerQuality();

  // Apply the dynamic-volume preference to the engine, and re-apply it when a
  // measurement lands while its track is already playing.
  useDynamicVolumePlayback({
    enabled: dynamicVolume.enabled,
    targetDb: dynamicVolume.targetDb,
    currentTrack: state.currentTrack,
  });

  const { eqPanelOpen, setEqPanelOpen, openEq } = useEqualizer(dispatch);

  // A dialog owns the keyboard while it is open (import/playlist/EQ sheet).
  const dialogOpen = Boolean(state.importModalOpen || state.playlistModal || eqPanelOpen);
  useGlobalShortcuts({
    dispatch, togglePlayPause, visualizerMode: state.visualizerMode, dialogOpen,
  });
  useNativeMenuActions({ dispatch, togglePlayPause, handleNext, handlePrev });
  useAppearance();

  // Load playlists on mount
  useEffect(() => {
    loadPlaylists();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const actions = useShellActions({
    dispatch,
    activePlaylistId: state.activePlaylistId,
    sortBy: state.sortBy,
    sortDir: state.sortDir,
    sidebarCollapsed: state.sidebarCollapsed,
    loadTracks, handleSelectPlaylist, handleSidebarCollapsedChange,
    handleImportComplete, handleResetDatabase, clearPlaybackError,
    dynamicVolume,
  });

  const {
    displayedTracks, player: playerProps, library: libraryProps,
    settings: settingsProps, playlists: playlistsProps, plugins: pluginsProps,
  } = useMainContentProps({
    tracks: state.tracks,
    activePlaylistId: state.activePlaylistId,
    playlistTracks: state.playlistTracks,
    sortBy: state.sortBy,
    sortDir: state.sortDir,
    audioElement: state.audioElement,
    audioRef,
    togglePlayPause, handleNext, handlePrev, handleSeek, playTrackFromList,
    onTracksChanged: actions.onTracksChanged,
    onSort: actions.onSort,
    onLibraryDirChange: actions.onLibraryDirChange,
    handleImportModeChange,
    handleDefaultVolumeChange,
    handleDefaultVisualizerChange,
    handleResetDatabaseWithLoudness: actions.handleResetDatabaseWithLoudness,
    handleAddToPlaylist, handleRemoveFromPlaylist, handleOpenCreateForTrack, handleSelectPlaylist,
    dynamicVolume,
    visualizerQualityTier, visualizerQualityTiers, changeVisualizerQuality,
    pluginRuntime, meta,
  });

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
        onNavigate={actions.navigate}
        trackCount={state.tracks.length}
        onImport={actions.openImport}
        playlists={state.playlists}
        activePlaylistId={state.activePlaylistId}
        onSelectPlaylist={handleSelectPlaylist}
        onCreatePlaylist={actions.openCreatePlaylist}
        onRenamePlaylist={actions.openRenamePlaylist}
        onEditPlaylist={actions.openEditPlaylist}
        onDeletePlaylist={handleDeletePlaylist}
        collapsed={state.sidebarCollapsed}
        onToggleCollapse={actions.toggleSidebar}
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
        onPlayModeChange={actions.onPlayModeChange}
        eqEnabled={state.eqEnabled}
        onOpenEq={openEq}
      />

      {/* Playback failures (missing file / undecodable codec) used to be
          console-only while the UI kept pretending to play. The reducer owns
          the error; this banner is the visible half and sits above PlayerBar. */}
      <PlaybackErrorNotice
        error={state.playbackError}
        onDismiss={actions.dismissPlaybackError}
      />

      <ErrorSurface />

      <MobileTabBar
        currentView={state.view}
        onNavigate={actions.navigate}
      />

      {state.importModalOpen && (
        <ImportModal
          onClose={actions.closeImport}
          onComplete={actions.handleImportCompleteWithLoudness}
          importMode={state.importMode}
        />
      )}

      {state.playlistModal && (
        <PlaylistModal
          mode={state.playlistModal.mode}
          playlist={state.playlistModal.playlist}
          allTracks={state.tracks}
          onClose={actions.closePlaylistModal}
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
