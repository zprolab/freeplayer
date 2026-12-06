import { createContext, useContext, useReducer, useRef, useSyncExternalStore, type Dispatch, type MutableRefObject, type ReactNode } from 'react';
import { getBackbone } from '@/app/instance';
import type { Track } from '@web/contract/models';
import type { PlayMode } from '@web/domain/playback/queue';
import type { TrackRef } from '@web/domain/player/state';
import {
  initialSessionState,
  sessionReducer,
  VIEWS,
  type PlaylistModalState,
  type SessionAction,
  type SessionState,
  type SortDirection,
  type ViewId,
} from '@/domain/session/store';

export type { PlaylistModalState, SortDirection, ViewId };

// The shell's UI state is the last loosely shaped model of the legacy→TS
// migration: every consumer used to be a JS module, and the shape is being
// replaced by the backbone stores feature by feature. It is declared here with
// the fields the shell actually reads and an `unknown` index signature for the
// keys still owned by the reducer until those slices move to the backbone.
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

/** The view model consumers read: session state + the transport snapshot. */
export interface PlayerState extends SessionState {
  currentTrack: ShellTrack | null;
  isPlaying: boolean;
  playbackError: PlaybackErrorInfo | null;
  queue: Track[];
  queueIndex: number;
  shuffledQueue: readonly TrackRef[];
  currentTime: number;
  duration: number;
  playMode: PlayMode;
}

export type PlayerAction = SessionAction;

export interface PlayerContextValue {
  state: PlayerState;
  dispatch: Dispatch<PlayerAction>;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  playSessionIdRef: MutableRefObject<number | null>;
  playStartTimeRef: MutableRefObject<number | null>;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export const initialState = initialSessionState;
export const reducer = sessionReducer;

export function PlayerProvider({ children }: { children?: ReactNode }) {
  const [uiState, dispatch] = useReducer(reducer, initialState);
  const backbone = getBackbone();
  // Transport is one store (player machine + queue + mode); the reducer above
  // keeps the UI-only state (library, view, dialogs, search, settings mirrors).
  const transport = useSyncExternalStore(
    (listener) => backbone.transport.subscribe(listener),
    () => backbone.transport.getState(),
  );

  const audioRef = useRef<HTMLAudioElement | null>(null);
  if (!audioRef.current) {
    // The playback engine owns the media element: recovery swaps it for a fresh
    // one (a MediaElementAudioSourceNode can never be re-created for the same
    // element), and the adapter mirrors that replacement into this ref.
    audioRef.current = (backbone.engine.audio || new Audio()) as HTMLAudioElement;
  }

  const storedTrack = transport.track;
  // currentTrack is always the library's row (byId), never a filtered query
  // result. Before the row is loaded the transport's TrackRef is the fallback.
  const fullTrack = storedTrack === null
    ? null
    : backbone.library.find(storedTrack.id) ?? storedTrack;
  const state: PlayerState = {
    ...uiState,
    // Transport-owned fields (single source: Backbone.transport snapshot).
    isPlaying: transport.status === 'playing',
    currentTime: transport.position,
    duration: transport.duration,
    playMode: transport.mode,
    queue: transport.queue as Track[],
    queueIndex: transport.queueIndex,
    shuffledQueue: transport.shuffled,
    // The backbone's TrackRef is a subset of a library row; when the row is not
    // loaded yet the transport snapshot is the only track the shell has.
    currentTrack: fullTrack as ShellTrack | null,
    playbackError: transport.error !== null
      ? {
          name: transport.error.code,
          message: transport.error.message,
          src: '',
          trackId: transport.error.trackId ?? undefined,
          trackTitle: storedTrack?.title ?? undefined,
        }
      : null,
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
