import { createContext, useContext, useReducer, useRef, useSyncExternalStore, type Dispatch, type MutableRefObject, type ReactNode } from 'react';
import { getBackbone } from '@/app/instance';

// The shell's UI state is intentionally loosely typed during the legacy→TS
// migration: every consumer is still a JS module, and the state shape is being
// replaced by the backbone stores feature by feature. The reducer/action
// boundary is typed so new TS call sites get checked.
export type PlayerState = Record<string, any>;

export interface PlayerAction {
  type: string;
  payload?: any;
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
    case 'SET': return { ...state, ...action.payload };
    case 'SET_TRACKS': return { ...state, tracks: action.payload };
    // A new current track only exists after engine.play() resolved, so reaching
    // this action means audio started for that track: the previous playback
    // error is stale.
    case 'SET_CURRENT_TRACK': return { ...state, currentTrack: action.payload, playbackError: null };
    case 'SET_TRACK_FIELDS': {
      const { id, fields } = action.payload || {};
      if (!id || !fields) return state;
      const patch = (t: any) => (t && t.id === id ? { ...t, ...fields } : t);
      return {
        ...state,
        currentTrack: state.currentTrack && state.currentTrack.id === id
          ? { ...state.currentTrack, ...fields }
          : state.currentTrack,
        tracks: state.tracks.map(patch),
        queue: state.queue.map(patch),
        playlistTracks: state.playlistTracks.map(patch),
      };
    }
    case 'SET_IS_PLAYING':
      // A successful start (payload true) is the other resolution point: the
      // user tried again and audio is actually running, so clear the notice.
      return { ...state, isPlaying: action.payload, playbackError: action.payload ? null : state.playbackError };
    case 'SET_PLAYBACK_ERROR': return { ...state, playbackError: action.payload || null };
    case 'SET_QUEUE': return { ...state, queue: action.payload };
    case 'SET_QUEUE_INDEX': return { ...state, queueIndex: action.payload };
    case 'SET_SHUFFLED_QUEUE': return { ...state, shuffledQueue: action.payload };
    case 'SET_VOLUME': return { ...state, volume: action.payload };
    case 'SET_AUDIO_ELEMENT': return { ...state, audioElement: action.payload };
    case 'SET_PLAY_MODE': return { ...state, playMode: action.payload, shuffledQueue: action.payload === 'shuffle' ? state.shuffledQueue : [] };
    case 'SET_PLAYLISTS': return { ...state, playlists: action.payload || [] };
    case 'SELECT_PLAYLIST': return { ...state, activePlaylistId: action.payload, playlistTracks: [], view: VIEWS.LIBRARY };
    case 'SET_PLAYLIST_TRACKS': return { ...state, playlistTracks: action.payload || [] };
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
    : uiState.tracks.find((track: { id: number }) => track.id === storedTrack.id) ?? storedTrack;
  const state: PlayerState = {
    ...uiState,
    // Derived transport view for the legacy components.
    isPlaying: player.status === 'playing',
    currentTime: player.position,
    duration: player.duration,
    currentTrack: fullTrack,
    playbackError: player.error !== null
      ? {
          name: player.error.code,
          message: player.error.message,
          src: '',
          trackId: player.error.trackId,
          trackTitle: storedTrack?.title ?? null,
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
