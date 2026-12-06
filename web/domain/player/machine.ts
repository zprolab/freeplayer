// Pure player state machine. Every transition is explicit and trackId-guarded:
// a late "started"/"progress"/"failed" from a previous track is dropped instead
// of corrupting the UI state.

import type { TrackId } from '@web/contract/models';
import type { PlaybackErrorCode, PlayerState, TrackRef } from './state';

export type PlayerEvent =
  | { type: 'play/requested'; track: TrackRef }
  | { type: 'media/started'; trackId: TrackId; duration: number }
  | { type: 'media/progress'; trackId: TrackId; position: number; duration?: number }
  | { type: 'media/failed'; trackId: TrackId; message: string; code?: PlaybackErrorCode }
  | { type: 'media/paused'; trackId: TrackId }
  | { type: 'media/ended'; trackId: TrackId }
  | { type: 'pause/requested' }
  | { type: 'resume/requested' }
  | { type: 'volume/changed'; volume: number }
  | { type: 'muted/changed'; muted: boolean }
  | { type: 'playback/reset' }
  | { type: 'error/cleared' };

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function isCurrent(state: PlayerState, trackId: TrackId): boolean {
  return state.track !== null && state.track.id === trackId;
}

export function playerReducer(state: PlayerState, event: PlayerEvent): PlayerState {
  switch (event.type) {
    case 'play/requested': {
      // Publish the attempted track immediately: this is the track the engine
      // will hold as soon as it starts, and it is still correct if it fails.
      return {
        ...state,
        status: 'loading',
        track: event.track,
        position: 0,
        duration: Math.max(0, event.track.duration),
        error: null,
      };
    }
    case 'media/started': {
      if (!isCurrent(state, event.trackId)) return state;
      return {
        ...state,
        status: 'playing',
        duration: Number.isFinite(event.duration) && event.duration > 0 ? event.duration : state.duration,
        error: null,
      };
    }
    case 'media/progress': {
      if (!isCurrent(state, event.trackId)) return state;
      if (state.status !== 'playing' && state.status !== 'paused') return state;
      const duration =
        event.duration !== undefined && Number.isFinite(event.duration) && event.duration > 0
          ? event.duration
          : state.duration;
      const position = clamp(event.position, 0, duration);
      if (position === state.position && duration === state.duration) return state;
      return { ...state, position, duration };
    }
    case 'media/failed': {
      if (!isCurrent(state, event.trackId)) return state;
      return {
        ...state,
        status: 'error',
        error: {
          code: event.code ?? 'PLAYBACK_FAILED',
          message: event.message,
          trackId: event.trackId,
        },
        position: 0,
      };
    }
    case 'media/paused': {
      if (!isCurrent(state, event.trackId) || state.status !== 'playing') return state;
      return { ...state, status: 'paused' };
    }
    case 'media/ended': {
      if (!isCurrent(state, event.trackId)) return state;
      // Keep the track so the player bar can offer replay; status drops back to
      // idle and position resets so the next start is unambiguous.
      return { ...state, status: 'idle', position: 0 };
    }
    case 'pause/requested': {
      if (state.status !== 'playing') return state;
      return { ...state, status: 'paused' };
    }
    case 'resume/requested': {
      if (state.status !== 'paused') return state;
      return { ...state, status: 'playing' };
    }
    case 'volume/changed': {
      const volume = clamp(event.volume, 0, 1);
      if (volume === state.volume) return state;
      return { ...state, volume };
    }
    case 'muted/changed': {
      if (event.muted === state.muted) return state;
      return { ...state, muted: event.muted };
    }
    case 'error/cleared': {
      if (state.error === null) return state;
      return { ...state, error: null };
    }
    case 'playback/reset':
      return {
        status: 'idle',
        track: null,
        position: 0,
        duration: 0,
        volume: state.volume,
        muted: state.muted,
        error: null,
      };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
