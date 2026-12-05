// Player domain state. The rule that the legacy app learned the hard way:
// the attempted track is part of the state *before* the engine starts, and a
// failed start keeps that track (engine and UI never disagree). Stale media
// events are ignored by trackId.

import type { Track, TrackId } from '@next/contract/models';

/** The subset of a track the player needs. Keeps state snapshots small. */
export type TrackRef = Pick<Track, 'id' | 'title' | 'artist' | 'album' | 'duration' | 'file_path'> & {
  cover_path?: string | null;
};

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export type PlaybackErrorCode = 'PLAYBACK_FAILED' | 'MEDIA_MISSING' | 'UNKNOWN';

export interface PlaybackError {
  code: PlaybackErrorCode;
  message: string;
  trackId: TrackId | null;
}

export interface PlayerState {
  status: PlaybackStatus;
  /** Never null while status is loading/playing/paused/error. */
  track: TrackRef | null;
  /** Seconds. */
  position: number;
  /** Seconds. */
  duration: number;
  /** 0..1 */
  volume: number;
  muted: boolean;
  error: PlaybackError | null;
}

export const initialPlayerState: PlayerState = {
  status: 'idle',
  track: null,
  position: 0,
  duration: 0,
  volume: 1,
  muted: false,
  error: null,
};
