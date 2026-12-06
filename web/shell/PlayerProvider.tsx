import { createContext, useContext, useReducer, useRef, useSyncExternalStore, type Dispatch, type MutableRefObject, type ReactNode } from 'react';
import { getBackbone } from '@/app/instance';
import type { Playlist, Track } from '@web/contract/models';
import type { PlayMode } from '@web/domain/playback/queue';
import type { TrackRef } from '@web/domain/player/state';

// The shell's UI state is the last loosely shaped model of the legacy→TS
// migration: every consumer used to be a JS module, and the shape is being
// replaced by the backbone stores feature by feature. It is declared here with
// the fields the shell actually reads and an `unknown` index signature for the
// keys still owned by the reducer until those slices move to the backbone.
export type ViewId = 'library' | 'now-playing' | 'stats' | 'plugins' | 'settings' | (string & {});
export type SortDirection = 'ASC' | 'DESC';
export type { PlayMode };

/** A track as the UI renders it. PlayerBar accepts extra columns, so the shell
 *  track carries an index signature; rows always come from the `tracks` table. */
export type ShellTrack = Track & Record<string, unknown>;

/** Last user-visible playback failure. Mirrors PlaybackErrorNotice's contract. */
export interface PlaybackErrorInfo {
  name?: string;
  message?: string;
  src?: string;
  trackId?: number;
  trackTitle?: string;
}

export interface PlaylistModalState {
  mode: 'create' | 'rename' | 'edit';
  playlist: Playlist | null;
}

export interface PlayerState {
  view: ViewId;
  tracks: Track[];
  currentTrack: ShellTrack | null;
  isPlaying: boolean;
  playbackError: PlaybackErrorInfo | null;
  queue: Track[];
  queueIndex: number;
  shuffledQueue: readonly TrackRef[];
  currentTime: number;
  duration: number;
  volume: number;
  audioElement: HTMLAudioElement | null;
  isLoading: boolean;
  isSetup: boolean;
  libraryDir: string;
  searchQuery: string;
  sortBy: string;
  sortDir: SortDirection;
  visualizerMode: string;
  importMode: string;
  importModalOpen: boolean;
  defaultVolume: number;
  defaultVisualizer: string;
  playMode: PlayMode;
  playlists: Playlist[];
  activePlaylistId: number | null;
  playlistTracks: Track[];
  playlistModal: PlaylistModalState | null;
  pendingAddTrack: Track | null;
  sidebarCollapsed: boolean;
  eqEnabled: boolean;
  /** Legacy keys still reached through the reducer; narrowing them is tracked
   *  per feature. Declared fields above keep their precise types. */
  [key: string]: unknown;
}

export interface PlayerAction {
  type: string;
  payload?: unknown;
}

export interface PlayerContextValue {
  state: PlayerState;
  dispatch: Dispatch<PlayerAction>;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  playSessionIdRef: MutableRefObject<number | null>;
  playStartTimeRef: MutableRefObject<number | null>;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

const VIEWS = {
  LIBRARY: 'library',
  NOW_PLAYING: 'now-playing',
  STATS: 'stats',
  PLUGINS: 'plugins',
  SETTINGS: 'settings',
};

// ── Action payload guards ────────────────────────────────────────────────────
// The dispatch channel is shared with still-JS-typed call sites, so payloads
// arrive as `unknown`. These guards admit exactly the shapes the reducer
// consumes; anything else is ignored instead of being spread into state.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A track row: the UI only requires an id to match/patch rows by identity. */
function isTrackLike(value: unknown): value is ShellTrack {
  return isRecord(value) && typeof value['id'] === 'number';
}

function isTrackList(value: unknown): value is Track[] {
  return Array.isArray(value) && value.every(isTrackLike);
}

function isPlaylistList(value: unknown): value is Playlist[] {
  return Array.isArray(value) && value.every((row) => isRecord(row) && typeof row['id'] === 'number');
}

function isPlaybackError(value: unknown): value is PlaybackErrorInfo {
  return isRecord(value) && typeof value['name'] === 'string';
}

function isPlayMode(value: unknown): value is PlayMode {
  return value === 'sequential' || value === 'repeat-one' || value === 'shuffle';
}

/** Media-element duck type: the engine can hand over a swapped-in element. */
function isAudioElementLike(value: unknown): value is HTMLAudioElement {
  return typeof value === 'object' && value !== null && 'src' in value;
}

export const initialState: PlayerState = {
  view: VIEWS.LIBRARY,
  tracks: [],
  currentTrack: null,
  isPlaying: false,
  // Last user-visible playback failure ({ name, message, src, trackId,
  // trackTitle }) or null. Decode failures / missing files used to reach only
  // the console, leaving the transport UI pretending to play.
  playbackError: null,
  queue: [],
  queueIndex: -1,
  shuffledQueue: [],
  currentTime: 0,
  duration: 0,
  volume: 0.8,
  // The engine replaces the media element when it has to rebuild a dead audio
  // path (after an audio interruption). Components observe the element through
  // this value so they never hold the dead one.
  audioElement: null,
  isLoading: true,
  isSetup: false,
  libraryDir: '',
  searchQuery: '',
  sortBy: 'imported_at',
  sortDir: 'DESC',
  visualizerMode: 'waveform',
  importMode: 'copy',
  importModalOpen: false,
  defaultVolume: 0.8,
  defaultVisualizer: 'waveform',
  playMode: 'sequential',
  playlists: [],
  activePlaylistId: null,
  playlistTracks: [],
  playlistModal: null,
  pendingAddTrack: null,
  sidebarCollapsed: false,
  eqEnabled: false,
};

export function reducer(state: PlayerState, action: PlayerAction): PlayerState {
  switch (action.type) {
    case 'SET':
      return isRecord(action.payload) ? { ...state, ...action.payload } : state;
    case 'SET_TRACKS':
      return isTrackList(action.payload) ? { ...state, tracks: action.payload } : state;
    // A new current track only exists after engine.play() resolved, so reaching
    // this action means audio started for that track: the previous playback
    // error is stale.
    case 'SET_CURRENT_TRACK':
      return isTrackLike(action.payload)
        ? { ...state, currentTrack: action.payload, playbackError: null }
        : state;
    case 'SET_TRACK_FIELDS': {
      const patch = action.payload;
      if (!isRecord(patch)) return state;
      const id = patch['id'];
      const fields = patch['fields'];
      if (typeof id !== 'number' || !isRecord(fields)) return state;
      const patchTrack = (track: Track): Track => (track.id === id ? { ...track, ...fields } : track);
      return {
        ...state,
        currentTrack: state.currentTrack && state.currentTrack.id === id
          ? { ...state.currentTrack, ...fields }
          : state.currentTrack,
        tracks: state.tracks.map(patchTrack),
        queue: state.queue.map(patchTrack),
        playlistTracks: state.playlistTracks.map(patchTrack),
      };
    }
    case 'SET_IS_PLAYING':
      // A successful start (payload true) is the other resolution point: the
      // user tried again and audio is actually running, so clear the notice.
      return typeof action.payload === 'boolean'
        ? { ...state, isPlaying: action.payload, playbackError: action.payload ? null : state.playbackError }
        : state;
    case 'SET_PLAYBACK_ERROR':
      return { ...state, playbackError: isPlaybackError(action.payload) ? action.payload : null };
    case 'SET_QUEUE':
      return isTrackList(action.payload) ? { ...state, queue: action.payload } : state;
    case 'SET_QUEUE_INDEX':
      return typeof action.payload === 'number' ? { ...state, queueIndex: action.payload } : state;
    case 'SET_SHUFFLED_QUEUE':
      return isTrackList(action.payload) ? { ...state, shuffledQueue: action.payload } : state;
    case 'SET_VOLUME':
      return typeof action.payload === 'number' ? { ...state, volume: action.payload } : state;
    case 'SET_AUDIO_ELEMENT':
      if (action.payload === null) return { ...state, audioElement: null };
      return isAudioElementLike(action.payload) ? { ...state, audioElement: action.payload } : state;
    case 'SET_PLAY_MODE':
      return isPlayMode(action.payload)
        ? { ...state, playMode: action.payload, shuffledQueue: action.payload === 'shuffle' ? state.shuffledQueue : [] }
        : state;
    case 'SET_PLAYLISTS':
      return isPlaylistList(action.payload) ? { ...state, playlists: action.payload } : { ...state, playlists: [] };
    case 'SELECT_PLAYLIST':
      return typeof action.payload === 'number'
        ? { ...state, activePlaylistId: action.payload, playlistTracks: [], view: VIEWS.LIBRARY }
        : state;
    case 'SET_PLAYLIST_TRACKS':
      return isTrackList(action.payload) ? { ...state, playlistTracks: action.payload } : { ...state, playlistTracks: [] };
    default: return state;
  }
}

export function PlayerProvider({ children }: { children?: ReactNode }) {
  const [uiState, dispatch] = useReducer(reducer, initialState);
  const backbone = getBackbone();
  // Transport state is owned by the backbone player store; the reducer above
  // keeps the UI-only state (library, view, dialogs, search, settings mirrors).
  const player = useSyncExternalStore(
    (listener) => backbone.player.subscribe(listener),
    () => backbone.player.getState(),
  );

  const audioRef = useRef<HTMLAudioElement | null>(null);
  if (!audioRef.current) {
    // The playback engine owns the media element: recovery swaps it for a fresh
    // one (a MediaElementAudioSourceNode can never be re-created for the same
    // element), and the adapter mirrors that replacement into this ref.
    audioRef.current = (backbone.engine.audio || new Audio()) as HTMLAudioElement;
  }

  const storedTrack = player.track;
  const fullTrack = storedTrack === null
    ? null
    : uiState.tracks.find((track) => track.id === storedTrack.id) ?? storedTrack;
  const state: PlayerState = {
    ...uiState,
    // Derived transport view for the legacy components.
    isPlaying: player.status === 'playing',
    currentTime: player.position,
    duration: player.duration,
    // The backbone's TrackRef is a subset of a library row; when the row is not
    // loaded yet the transport snapshot is the only track the shell has.
    currentTrack: fullTrack as ShellTrack | null,
    playbackError: player.error !== null
      ? {
          name: player.error.code,
          message: player.error.message,
          src: '',
          trackId: player.error.trackId ?? undefined,
          trackTitle: storedTrack?.title ?? undefined,
        }
      : uiState.playbackError,
  };
  const playSessionIdRef = useRef<number | null>(null);
  const playStartTimeRef = useRef<number | null>(null);

  const value: PlayerContextValue = { state, dispatch, audioRef, playSessionIdRef, playStartTimeRef };
  return (
    <PlayerContext.Provider value={value}>
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider');
  return ctx;
}

export { VIEWS };
