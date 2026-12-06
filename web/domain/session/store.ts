// Session store: the shell's UI-only state. Transport facts (status, position,
// queue, mode, current track) live in domain/transport; library rows in
// domain/library. What remains here is genuinely transient UI state — the view,
// search/sort, dialogs, drafts, and settings mirrors the screens read.
import type { Playlist, Track } from '@web/contract/models';

export type ViewId = 'library' | 'now-playing' | 'stats' | 'plugins' | 'settings' | (string & {});
export type SortDirection = 'ASC' | 'DESC';

export interface PlaylistModalState {
  mode: 'create' | 'rename' | 'edit';
  playlist: Playlist | null;
}

export interface SessionState {
  view: ViewId;
  tracks: Track[];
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

export interface SessionAction {
  type: string;
  payload?: unknown;
}

export const VIEWS = {
  LIBRARY: 'library',
  NOW_PLAYING: 'now-playing',
  STATS: 'stats',
  PLUGINS: 'plugins',
  SETTINGS: 'settings',
};

// ── Action payload guards ────────────────────────────────────────────────────
// The dispatch channel is shared with still-JS-typed call sites, so payloads
// arrive as `unknown`; these guards admit exactly the shapes the reducer
// consumes and ignore the rest instead of spreading them into state.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A track row: the UI only requires an id to match/patch rows by identity. */
function isTrackLike(value: unknown): value is Track {
  return isRecord(value) && typeof value['id'] === 'number';
}

function isTrackList(value: unknown): value is Track[] {
  return Array.isArray(value) && value.every(isTrackLike);
}

function isPlaylistList(value: unknown): value is Playlist[] {
  return Array.isArray(value) && value.every((row) => isRecord(row) && typeof row['id'] === 'number');
}

/** Media-element duck type: the engine can hand over a swapped-in element. */
function isAudioElementLike(value: unknown): value is HTMLAudioElement {
  return typeof value === 'object' && value !== null && 'src' in value;
}

export const initialSessionState: SessionState = {
  view: VIEWS.LIBRARY,
  tracks: [],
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
  playlists: [],
  activePlaylistId: null,
  playlistTracks: [],
  playlistModal: null,
  pendingAddTrack: null,
  sidebarCollapsed: false,
  eqEnabled: false,
};

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'SET':
      return isRecord(action.payload) ? { ...state, ...action.payload } : state;
    case 'SET_TRACKS':
      return isTrackList(action.payload) ? { ...state, tracks: action.payload } : state;
    case 'SET_TRACK_FIELDS': {
      const patch = action.payload;
      if (!isRecord(patch)) return state;
      const id = patch['id'];
      const fields = patch['fields'];
      if (typeof id !== 'number' || !isRecord(fields)) return state;
      const patchTrack = (track: Track): Track => (track.id === id ? { ...track, ...fields } : track);
      return {
        ...state,
        tracks: state.tracks.map(patchTrack),
        playlistTracks: state.playlistTracks.map(patchTrack),
      };
    }
    case 'SET_VOLUME':
      return typeof action.payload === 'number' ? { ...state, volume: action.payload } : state;
    case 'SET_AUDIO_ELEMENT':
      if (action.payload === null) return { ...state, audioElement: null };
      return isAudioElementLike(action.payload) ? { ...state, audioElement: action.payload } : state;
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
