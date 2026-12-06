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

  it('initialState has no playback error', () => {
    expect(initialState.playbackError).toBeNull();
  });

  it('SET_PLAYBACK_ERROR stores a failure and null clears it', () => {
    const error = {
      name: 'MEDIA_ERR_DECODE',
      message: 'decode failed',
      src: 'media://%2Fmusic%2Fa.flac',
      trackId: 1,
      trackTitle: 'A',
    };
    let state = reducer(baseState({ playbackError: null }), { type: 'SET_PLAYBACK_ERROR', payload: error });
    expect(state.playbackError).toEqual(error);
    expect(state.isPlaying).toBe(false);

    state = reducer(state, { type: 'SET_PLAYBACK_ERROR', payload: null });
    expect(state.playbackError).toBeNull();
  });

  it('SET_IS_PLAYING true clears a playback error, false keeps it', () => {
    const error = { name: 'PLAY_REJECTED', message: 'not allowed', trackId: 1, trackTitle: 'A' };
    let state = reducer(baseState(), { type: 'SET_PLAYBACK_ERROR', payload: error });

    // The error branch reporting the failure also stops playback — that must
    // not erase the notice it just set.
    state = reducer(state, { type: 'SET_IS_PLAYING', payload: false });
    expect(state.playbackError).toEqual(error);

    // A later successful start resolves it.
    state = reducer(state, { type: 'SET_IS_PLAYING', payload: true });
    expect(state.isPlaying).toBe(true);
    expect(state.playbackError).toBeNull();
  });

  it('SET_CURRENT_TRACK clears a playback error', () => {
    const error = { name: 'MEDIA_ERR_SRC_NOT_SUPPORTED', message: 'missing file', trackId: 1, trackTitle: 'A' };
    let state = reducer(baseState(), { type: 'SET_PLAYBACK_ERROR', payload: error });
    state = reducer(state, { type: 'SET_CURRENT_TRACK', payload: { id: 2, title: 'B' } });
    expect(state.currentTrack).toEqual({ id: 2, title: 'B' });
    expect(state.playbackError).toBeNull();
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

  it('existing actions keep working', () => {
    let state = baseState();
    state = reducer(state, { type: 'SET', payload: { isPlaying: true } });
    expect(state.isPlaying).toBe(true);
    state = reducer(state, { type: 'SET_PLAYLISTS', payload: [{ id: 5 }] });
    expect(state.playlists).toEqual([{ id: 5 }]);
    state = reducer(state, { type: 'SELECT_PLAYLIST', payload: 5 });
    expect(state.activePlaylistId).toBe(5);
    expect(state.playlistTracks).toEqual([]);
    state = reducer(state, { type: 'SET_CURRENT_TRACK', payload: { id: 1 } });
    expect(state.currentTrack).toEqual({ id: 1 });
    expect(reducer(state, { type: 'UNKNOWN', payload: {} })).toBe(state);
  });
});
