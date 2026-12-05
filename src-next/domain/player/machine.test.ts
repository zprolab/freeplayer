import { describe, expect, it } from 'vitest';

import type { Track } from '@next/contract/models';
import { playerReducer } from '@next/domain/player/machine';
import type { PlayerEvent } from '@next/domain/player/machine';
import { initialPlayerState, type PlayerState, type TrackRef } from '@next/domain/player/state';
import { progressRatio } from '@next/domain/player/selectors';

const track: TrackRef = {
  id: 1,
  title: 'Song',
  artist: 'Artist',
  album: 'Album',
  duration: 200,
  file_path: '/music/song.flac',
};

const otherTrack: TrackRef = { ...track, id: 2, title: 'Other' };

function run(events: PlayerEvent[], from: PlayerState = initialPlayerState): PlayerState {
  return events.reduce(playerReducer, from);
}

describe('player machine', () => {
  it('publishes the attempted track before playback starts', () => {
    const state = run([{ type: 'play/requested', track }]);
    expect(state.status).toBe('loading');
    expect(state.track).toEqual(track);
    expect(state.duration).toBe(200);
    expect(state.error).toBeNull();
  });

  it('keeps the attempted track when playback fails (UI/engine stay aligned)', () => {
    const state = run([
      { type: 'play/requested', track },
      { type: 'media/failed', trackId: 1, message: 'decode error' },
    ]);
    expect(state.status).toBe('error');
    expect(state.track?.id).toBe(1);
    expect(state.error).toMatchObject({ code: 'PLAYBACK_FAILED', message: 'decode error', trackId: 1 });
    expect(state.position).toBe(0);
  });

  it('ignores a started event for a stale track', () => {
    const state = run([
      { type: 'play/requested', track: otherTrack },
      { type: 'media/started', trackId: 1, duration: 200 },
    ]);
    expect(state.status).toBe('loading');
    expect(state.track?.id).toBe(2);
  });

  it('ignores progress and failures from a stale track', () => {
    const state = run([
      { type: 'play/requested', track },
      { type: 'media/started', trackId: 1, duration: 200 },
      { type: 'media/progress', trackId: 2, position: 50 },
      { type: 'media/failed', trackId: 2, message: 'stale' },
    ]);
    expect(state.position).toBe(0);
    expect(state.status).toBe('playing');
    expect(state.error).toBeNull();
  });

  it('tracks position within the duration and ignores no-op updates', () => {
    const playing = run([
      { type: 'play/requested', track },
      { type: 'media/started', trackId: 1, duration: 200 },
    ]);
    const moved = playerReducer(playing, { type: 'media/progress', trackId: 1, position: 42.5 });
    expect(moved.position).toBe(42.5);
    expect(progressRatio(moved)).toBeCloseTo(0.2125);
    expect(playerReducer(moved, { type: 'media/progress', trackId: 1, position: 42.5 })).toBe(moved);
    expect(playerReducer(moved, { type: 'media/progress', trackId: 1, position: 999 }).position).toBe(200);
  });

  it('handles pause/resume requests only from valid states', () => {
    const playing = run([
      { type: 'play/requested', track },
      { type: 'media/started', trackId: 1, duration: 200 },
    ]);
    expect(playerReducer(playing, { type: 'resume/requested' })).toBe(playing);
    const paused = playerReducer(playing, { type: 'pause/requested' });
    expect(paused.status).toBe('paused');
    expect(playerReducer(paused, { type: 'pause/requested' })).toBe(paused);
    expect(playerReducer(paused, { type: 'resume/requested' }).status).toBe('playing');
  });

  it('accepts a native pause event and ignores it for a stale track', () => {
    const playing = run([
      { type: 'play/requested', track },
      { type: 'media/started', trackId: 1, duration: 200 },
    ]);
    expect(playerReducer(playing, { type: 'media/paused', trackId: 2 })).toBe(playing);
    expect(playerReducer(playing, { type: 'media/paused', trackId: 1 }).status).toBe('paused');
  });

  it('ends to idle while keeping the track, and clears position', () => {
    const state = run([
      { type: 'play/requested', track },
      { type: 'media/started', trackId: 1, duration: 200 },
      { type: 'media/progress', trackId: 1, position: 199 },
      { type: 'media/ended', trackId: 1 },
    ]);
    expect(state.status).toBe('idle');
    expect(state.track?.id).toBe(1);
    expect(state.position).toBe(0);
  });

  it('clamps volume and dedupes mute changes', () => {
    const state = run([
      { type: 'volume/changed', volume: 2 },
      { type: 'muted/changed', muted: true },
    ]);
    expect(state.volume).toBe(1);
    expect(state.muted).toBe(true);
    expect(playerReducer(state, { type: 'muted/changed', muted: true })).toBe(state);
    expect(playerReducer(state, { type: 'volume/changed', volume: -1 }).volume).toBe(0);
  });

  it('resets playback but keeps volume/mute preferences', () => {
    const state = run([
      { type: 'volume/changed', volume: 0.3 },
      { type: 'muted/changed', muted: true },
      { type: 'play/requested', track },
      { type: 'playback/reset' },
    ]);
    expect(state).toEqual({ ...initialPlayerState, volume: 0.3, muted: true });
  });

  it('does not mutate the previous state', () => {
    const before = { ...initialPlayerState };
    const after = playerReducer(before, { type: 'play/requested', track });
    expect(before).toEqual(initialPlayerState);
    expect(before.track).toBeNull();
    expect(after).not.toBe(before);
    expect(after.track).toMatchObject({ id: track.id, title: track.title });
  });
});
