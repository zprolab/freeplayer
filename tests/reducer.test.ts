import { describe, it, expect } from 'vitest';
import { reducer, initialState } from '@/shell/PlayerProvider';

function baseState(overrides = {}): Parameters<typeof reducer>[0] {
  // Only the slices the reducer tests exercise: the rest of PlayerState keeps
  // its production defaults, which the reducer under test never reads.
  return {
    tracks: [],
    currentTrack: null,
    queue: [],
    queueIndex: -1,
    shuffledQueue: [],
    playlistTracks: [],
    playlists: [],
    activePlaylistId: null,
    isPlaying: false,
    ...overrides,
  } as unknown as Parameters<typeof reducer>[0];
}

describe('PlayerContext reducer', () => {
  it('SET_TRACK_FIELDS merges fields into the matching track everywhere', () => {
    const trackA = { id: 1, title: 'A', cover_path: null };
    const trackB = { id: 2, title: 'B', cover_path: null };
    const state = baseState({
      currentTrack: trackA,
      tracks: [{ ...trackA }, { ...trackB }],
      queue: [{ ...trackB }],
      playlistTracks: [{ ...trackA }],
    });

    const next = reducer(state, { type: 'SET_TRACK_FIELDS', payload: { id: 1, fields: { cover_path: '/covers/1.jpg' } } });

    expect(next.currentTrack).toEqual({ id: 1, title: 'A', cover_path: '/covers/1.jpg' });
    expect(next.tracks[0].cover_path).toBe('/covers/1.jpg');
    expect(next.playlistTracks[0].cover_path).toBe('/covers/1.jpg');
    // Track B untouched everywhere
    expect(next.tracks[1].cover_path).toBeNull();
    expect(next.queue[0].cover_path).toBeNull();
    // Other state preserved
    expect(next.queueIndex).toBe(-1);
    expect(next.isPlaying).toBe(false);
  });

  it('SET_TRACK_FIELDS does not clobber a different current track', () => {
    const state = baseState({
      currentTrack: { id: 2, title: 'B', cover_path: null },
      tracks: [{ id: 1, title: 'A', cover_path: null }],
    });

    const next = reducer(state, { type: 'SET_TRACK_FIELDS', payload: { id: 1, fields: { cover_path: '/covers/1.jpg' } } });

    expect(next.currentTrack).toEqual({ id: 2, title: 'B', cover_path: null });
    expect(next.tracks[0].cover_path).toBe('/covers/1.jpg');
  });

  it('SET_TRACK_FIELDS is a no-op without an id or fields', () => {
    const state = baseState({ currentTrack: { id: 1 } });
    expect(reducer(state, { type: 'SET_TRACK_FIELDS', payload: {} })).toBe(state);
    expect(reducer(state, { type: 'SET_TRACK_FIELDS', payload: null })).toBe(state);
  });

  it('initialState has sidebarCollapsed defaulting to false', () => {
    expect(initialState.sidebarCollapsed).toBe(false);
  });

  it('SET merges sidebarCollapsed into state', () => {
    const next = reducer(initialState, { type: 'SET', payload: { sidebarCollapsed: true } });
    expect(next.sidebarCollapsed).toBe(true);
  });

  it('SET_AUDIO_ELEMENT carries the element an output recovery swapped in', () => {
    // The engine rebuilds element + context when the audio device is taken
    // away. Components observe the element through state, so a stale
    // audioRef.current cannot leave the visualiser watching a dead element.
    expect(initialState.audioElement).toBeNull();
    const element = { src: 'media://x' };
    const next = reducer(baseState(), { type: 'SET_AUDIO_ELEMENT', payload: element });
    expect(next.audioElement).toBe(element);
  });

  // Transport actions (SET_CURRENT_TRACK/SET_IS_PLAYING/SET_PLAYBACK_ERROR)
  // moved to the backbone player store; the reducer keeps UI-only state.
  it('SET_QUEUE / SET_QUEUE_INDEX / SET_SHUFFLED_QUEUE still mirror the QueueStore', () => {
    let state = baseState();
    state = reducer(state, { type: 'SET_QUEUE', payload: [{ id: 1 }, { id: 2 }] });
    expect(state.queue).toHaveLength(2);
    state = reducer(state, { type: 'SET_QUEUE_INDEX', payload: 1 });
    expect(state.queueIndex).toBe(1);
    state = reducer(state, { type: 'SET_SHUFFLED_QUEUE', payload: [{ id: 2 }, { id: 1 }] });
    expect(state.shuffledQueue).toEqual([{ id: 2 }, { id: 1 }]);
  });

  it('SET_PLAY_MODE clears the shuffle mirror only when leaving shuffle', () => {
    let state = baseState({ shuffledQueue: [{ id: 2 }] });
    state = reducer(state, { type: 'SET_PLAY_MODE', payload: 'shuffle' });
    expect(state.playMode).toBe('shuffle');
    expect(state.shuffledQueue).toEqual([{ id: 2 }]);
    state = reducer(state, { type: 'SET_PLAY_MODE', payload: 'sequential' });
    expect(state.shuffledQueue).toEqual([]);
  });

  it('SET_VOLUME mirrors the volume slider state', () => {
    const state = reducer(baseState(), { type: 'SET_VOLUME', payload: 0.42 });
    expect(state.volume).toBe(0.42);
  });

  it('SELECT_PLAYLIST clears the previous playlist tracks', () => {
    let state = baseState({ playlistTracks: [{ id: 9 }] });
    state = reducer(state, { type: 'SELECT_PLAYLIST', payload: 7 });
    expect(state.activePlaylistId).toBe(7);
    expect(state.playlistTracks).toEqual([]);
  });

  it('existing actions keep working', () => {
    let state = baseState();
    state = reducer(state, { type: 'SET', payload: { isPlaying: true } });
    expect(state.isPlaying).toBe(true);
    state = reducer(state, { type: 'SET_PLAYLISTS', payload: [{ id: 5 }] });
    expect(state.playlists).toEqual([{ id: 5 }]);
    state = reducer(state, { type: 'SELECT_PLAYLIST', payload: 5 });
    expect(state.activePlaylistId).toBe(5);
    expect(state.playlistTracks).toEqual([]);
    expect(reducer(state, { type: 'UNKNOWN', payload: {} })).toBe(state);
  });
});
