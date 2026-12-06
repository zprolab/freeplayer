import { describe, it, expect } from 'vitest';
import { reducer, initialState } from '@/shell/PlayerProvider';

function baseState(overrides = {}): Parameters<typeof reducer>[0] {
  // Only the slices the reducer tests exercise: the rest of PlayerState keeps
  // its production defaults, which the reducer under test never reads.
  return {
    tracks: [],
    playlistTracks: [],
    playlists: [],
    activePlaylistId: null,
    ...overrides,
  } as unknown as Parameters<typeof reducer>[0];
}

describe('PlayerContext reducer', () => {
  it('SET_TRACK_FIELDS merges fields into the matching track everywhere the reducer owns', () => {
    const trackA = { id: 1, title: 'A', cover_path: null };
    const trackB = { id: 2, title: 'B', cover_path: null };
    const state = baseState({
      tracks: [{ ...trackA }, { ...trackB }],
      playlistTracks: [{ ...trackA }],
    });

    const next = reducer(state, { type: 'SET_TRACK_FIELDS', payload: { id: 1, fields: { cover_path: '/covers/1.jpg' } } });

    expect(next.tracks[0].cover_path).toBe('/covers/1.jpg');
    expect(next.playlistTracks[0].cover_path).toBe('/covers/1.jpg');
    // Track B untouched everywhere
    expect(next.tracks[1].cover_path).toBeNull();
  });

  it('SET_TRACK_FIELDS leaves non-matching rows alone', () => {
    const state = baseState({ tracks: [{ id: 1, title: 'A', cover_path: null }] });
    const next = reducer(state, { type: 'SET_TRACK_FIELDS', payload: { id: 2, fields: { cover_path: '/covers/2.jpg' } } });
    expect(next.tracks[0].cover_path).toBeNull();
  });

  it('SET_TRACK_FIELDS is a no-op without an id or fields', () => {
    const state = baseState();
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

  // Transport facts (status/position/queue/mode/currentTrack) belong to
  // Backbone.transport now; the reducer must not own or mirror them.
  it('the reducer owns no transport fields and ignores their old actions', () => {
    for (const key of ['queue', 'queueIndex', 'shuffledQueue', 'playMode', 'currentTrack', 'isPlaying', 'playbackError']) {
      expect(initialState).not.toHaveProperty(key);
    }
    const next = reducer(initialState, { type: 'SET_QUEUE', payload: [{ id: 1 }] });
    expect(next).not.toHaveProperty('queue');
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
