// Memoised prop groups for MainContent, plus the displayed track list the
// library renders. Extracted verbatim from App.tsx:
//
// App re-renders on every timeupdate (~4/s while playing), and every inline
// handler became a new function identity on each of those renders. memo()
// inside Library compares props identity, so `onSort`/`onTracksChanged`
// changing meant the whole track table re-rendered for a clock tick. These
// callbacks are what the memo needs to stay effective; the grouped objects
// below keep the shape MainContent already expects.
import { useMemo } from 'react';
import type { MutableRefObject } from 'react';
import type { LoudnessStatus, Track } from '@web/contract/models';
import type { QualityTier } from '@/features/preferences/useVisualizerQuality';
import type {
  MainContentLibraryProps, MainContentLoudnessProps, MainContentPlayerProps,
  MainContentPlaylistsProps, MainContentPluginsProps, MainContentSettingsProps,
} from '@/shell/MainContent';
import type { PluginRuntime, PluginMetaRegistry } from '@/features/plugins/ui/PluginPage';
import { sortTracks } from '@/features/library/store';

/** The slice of useDynamicVolume the shell renders and forwards. */
interface DynamicVolumeSource {
  loaded: boolean;
  enabled: boolean;
  targetDb: number;
  status: LoudnessStatus;
  percent: number;
  analyzing: boolean;
  error: string | null;
  changeEnabled: (next: boolean) => Promise<void>;
  changeTarget: (value: unknown) => Promise<void>;
  scanNow: () => void;
}

export interface UseMainContentPropsInput {
  tracks: Track[];
  activePlaylistId: number | null;
  playlistTracks: Track[];
  sortBy: string;
  sortDir: 'ASC' | 'DESC';
  audioElement: HTMLAudioElement | null;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  togglePlayPause: () => void;
  handleNext: () => void;
  handlePrev: () => void;
  handleSeek: (time: number) => void;
  playTrackFromList: MainContentPlayerProps['playTrackFromList'];
  onTracksChanged: () => void;
  onSort: (column: string) => void;
  onLibraryDirChange: (directory: string) => void;
  handleImportModeChange: (mode: string) => Promise<void>;
  handleDefaultVolumeChange: (volume: number) => Promise<void>;
  handleDefaultVisualizerChange: (mode: string) => Promise<void>;
  handleResetDatabaseWithLoudness: () => Promise<void>;
  handleAddToPlaylist: MainContentPlaylistsProps['onAddToPlaylist'];
  handleRemoveFromPlaylist: MainContentPlaylistsProps['onRemoveFromPlaylist'];
  handleOpenCreateForTrack: MainContentPlaylistsProps['onCreatePlaylistForTrack'];
  handleSelectPlaylist: MainContentPlaylistsProps['onSelectPlaylist'];
  dynamicVolume: DynamicVolumeSource;
  visualizerQualityTier: QualityTier;
  visualizerQualityTiers: QualityTier[];
  changeVisualizerQuality: (tierId: unknown) => void;
  pluginRuntime: PluginRuntime | null;
  meta: PluginMetaRegistry | null;
}

export interface MainContentPropsSlices {
  displayedTracks: Track[];
  player: MainContentPlayerProps;
  library: MainContentLibraryProps;
  settings: MainContentSettingsProps;
  playlists: MainContentPlaylistsProps;
  plugins: MainContentPluginsProps;
}

export function useMainContentProps({
  tracks, activePlaylistId, playlistTracks, sortBy, sortDir,
  audioElement, audioRef,
  togglePlayPause, handleNext, handlePrev, handleSeek, playTrackFromList,
  onTracksChanged, onSort, onLibraryDirChange, handleImportModeChange,
  handleDefaultVolumeChange, handleDefaultVisualizerChange, handleResetDatabaseWithLoudness,
  handleAddToPlaylist, handleRemoveFromPlaylist, handleOpenCreateForTrack, handleSelectPlaylist,
  dynamicVolume, visualizerQualityTier, visualizerQualityTiers, changeVisualizerQuality,
  pluginRuntime, meta,
}: UseMainContentPropsInput): MainContentPropsSlices {
  const displayedTracks = useMemo<Track[]>(() => {
    if (activePlaylistId === null) return tracks;
    // The playlist view cannot ask the host to sort — getPlaylistTracks takes no
    // sort parameters — so it uses the shared comparator that mirrors the host's
    // semantics (see features/library/store.js).
    return sortTracks(playlistTracks, sortBy, sortDir);
    // tracks is a deps prerequisite: loadTracks replaces it on startup
    // while the other deps stay identical, and without it the memo would
    // freeze at the initial [] and show an empty library forever.
  }, [tracks, activePlaylistId, playlistTracks, sortBy, sortDir]);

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
    audioElement: audioElement || audioRef.current,
  }), [togglePlayPause, handleNext, handlePrev, handleSeek, playTrackFromList, audioRef, audioElement]);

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

  return {
    displayedTracks,
    player: playerProps,
    library: libraryProps,
    settings: settingsProps,
    playlists: playlistsProps,
    plugins: pluginsProps,
  };
}
