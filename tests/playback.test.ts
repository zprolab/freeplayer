import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { computeNextIndex, computePrevIndex, shuffleArray, buildShuffleOrder } from '@/domain/playback/queue';

const tracks = [
  { id: 1, title: 'A', file_path: 'path-A' }, { id: 2, title: 'B', file_path: 'path-B' },
  { id: 3, title: 'C', file_path: 'path-C' }, { id: 4, title: 'D', file_path: 'path-D' },
];

describe('computeNextIndex', () => {
  it('moves to the next track in sequential mode', () => {
    expect(computeNextIndex({ queue: tracks, queueIndex: 0, playMode: 'sequential', shuffledQueue: [] })).toEqual({ nextIdx: 1, reshuffled: null });
    expect(computeNextIndex({ queue: tracks, queueIndex: 2, playMode: 'sequential', shuffledQueue: [] })).toEqual({ nextIdx: 3, reshuffled: null });
  });

  it('wraps to the first track after the last in sequential mode', () => {
    expect(computeNextIndex({ queue: tracks, queueIndex: 3, playMode: 'sequential', shuffledQueue: [] }).nextIdx).toBe(0);
  });

  it('follows the shuffled order when it matches the queue', () => {
    const shuffled = [tracks[2], tracks[0], tracks[3], tracks[1]]; // ids [3,1,4,2]
    const r = computeNextIndex({ queue: tracks, queueIndex: 0, playMode: 'shuffle', shuffledQueue: shuffled });
    expect(r.reshuffled).toBeNull();
    // current track (id 1) sits at shuffled position 1 → next is shuffled[2] = id 4
    expect(r.nextIdx).toBe(3);
  });

  it('wraps to the head of the same shuffle order (no mid-cycle re-roll)', () => {
    // The stored order IS the queue order: the current track is last, so the
    // next one wraps back to the head instead of re-rolling. Re-rolling used
    // to repeat the track just played and skip tracks that never came up.
    const shuffled = [...tracks];
    const r = computeNextIndex({ queue: tracks, queueIndex: 3, playMode: 'shuffle', shuffledQueue: shuffled });
    expect(r.reshuffled).toBeNull();
    expect(r.nextIdx).toBe(0);
  });

  it('skips rather than playing the wrong track when the order no longer matches', () => {
    // The queue was replaced, so the current track is not in the stored order.
    // Advancing from findIndex === -1 landed on shuffled[1] and silently played
    // an unrelated track.
    const stale = [tracks[2], tracks[3]];
    const r = computeNextIndex({ queue: tracks, queueIndex: 0, playMode: 'shuffle', shuffledQueue: stale });
    expect(r).toEqual({ nextIdx: -1, reshuffled: null });
  });

  it('uses the queue as the shuffle order when none is stored', () => {
    const r = computeNextIndex({ queue: tracks, queueIndex: 1, playMode: 'shuffle', shuffledQueue: [] });
    expect(r.nextIdx).toBe(2);
    expect(r.reshuffled).toBeNull();
  });

  it('wraps to the head when no order is stored', () => {
    const r = computeNextIndex({ queue: tracks, queueIndex: 3, playMode: 'shuffle', shuffledQueue: [] });
    expect(r.reshuffled).toBeNull();
    expect(r.nextIdx).toBe(0);
  });

  it('returns -1 for an empty queue', () => {
    expect(computeNextIndex({ queue: [], queueIndex: 0, playMode: 'sequential', shuffledQueue: [] })).toEqual({ nextIdx: -1, reshuffled: null });
  });
});

describe('buildShuffleOrder', () => {
  it('puts the current track first and every other track exactly once', () => {
    const order = buildShuffleOrder(tracks, 3);
    expect(order[0].id).toBe(3);
    expect(order).toHaveLength(tracks.length);
    expect([...order].map(t => t.id).sort()).toEqual([1, 2, 3, 4]);
  });

  it('covers the whole queue in one pass (the old swap made a cycle repeat and skip)', () => {
    for (let attempt = 0; attempt < 25; attempt++) {
      let order = buildShuffleOrder(tracks, 2);
      const played = [order[0].id];
      let queueIndex = tracks.findIndex(t => t.id === order[0].id);
      let stored = order;
      for (let step = 0; step < tracks.length - 1; step++) {
        const r = computeNextIndex({ queue: tracks, queueIndex, playMode: 'shuffle', shuffledQueue: stored });
        queueIndex = r.nextIdx;
        played.push(tracks[queueIndex].id);
      }
      expect(new Set(played).size).toBe(tracks.length);
      expect(played[0]).toBe(2);
    }
  });

  it('still includes a track that is not in the list it is asked about', () => {
    const order = buildShuffleOrder(tracks, 99);
    expect(order).toHaveLength(tracks.length);
    expect([...order].map(t => t.id).sort()).toEqual([1, 2, 3, 4]);
  });
});

describe('computePrevIndex', () => {
  it('goes to the previous track in sequential mode', () => {
    expect(computePrevIndex({ queue: tracks, queueIndex: 2, currentTime: 1, playMode: 'sequential', shuffledQueue: [] }).prevIdx).toBe(1);
  });

  it('wraps to the last track before the first in sequential mode', () => {
    expect(computePrevIndex({ queue: tracks, queueIndex: 0, currentTime: 1, playMode: 'sequential', shuffledQueue: [] }).prevIdx).toBe(3);
  });

  it('restarts the current track when more than 3s elapsed', () => {
    expect(computePrevIndex({ queue: tracks, queueIndex: 1, currentTime: 4, playMode: 'sequential', shuffledQueue: [] }).prevIdx).toBe(1);
  });

  it('steps back through the shuffled order', () => {
    const shuffled = [tracks[2], tracks[0], tracks[3], tracks[1]]; // ids [3,1,4,2]
    // current track (id 3) is shuffled position 0 → wraps to the last entry (id 2)
    const r = computePrevIndex({ queue: tracks, queueIndex: 2, currentTime: 1, playMode: 'shuffle', shuffledQueue: shuffled });
    expect(r.prevIdx).toBe(1);
  });

  it('wraps to the last shuffled track from the first', () => {
    const shuffled = [tracks[2], tracks[0], tracks[3], tracks[1]];
    // current track is id 1 (queue idx 0), shuffled position 1 → previous is id 3
    const r = computePrevIndex({ queue: tracks, queueIndex: 0, currentTime: 1, playMode: 'shuffle', shuffledQueue: shuffled });
    expect(r.prevIdx).toBe(2);
  });

  it('returns -1 for an empty queue', () => {
    expect(computePrevIndex({ queue: [], queueIndex: 0, currentTime: 1, playMode: 'sequential', shuffledQueue: [] }).prevIdx).toBe(-1);
  });

  it('bails out when the stored shuffle order no longer contains the current track', () => {
    // findIndex === -1 used to fall through to the wrap branch and jump to the
    // last entry of an unrelated order.
    const stale = [tracks[2], tracks[3]];
    expect(computePrevIndex({ queue: tracks, queueIndex: 0, currentTime: 1, playMode: 'shuffle', shuffledQueue: stale }).prevIdx).toBe(-1);
  });
});

describe('shuffleArray', () => {
  it('returns a permutation of the same tracks without mutating the input', () => {
    const input = tracks.slice();
    const shuffled = shuffleArray(input);
    expect(shuffled).toHaveLength(tracks.length);
    expect(shuffled.map(t => t.id).sort()).toEqual(tracks.map(t => t.id).sort());
    expect(input).toEqual(tracks);
  });
});

// ── Hook-level tests: session lifecycle, volume clamp, next/prev wiring ──
// Same lightweight react harness pattern as useAutoMeta.test.ts. useCallback
// is mocked to identity (no dispatcher in a plain-node environment); the refs
// stay stable by call order and effects are pushed for manual driving.

// The hoisted harness state is declared here (before the imports) because
// vi.mock factories run hoisted; the arrays need explicit element types since
// TypeScript infers `[]` as `never[]`. Effects are React EffectCallbacks, refs
// are the useRef slots the mocked hook hands back.
const { hookState } = vi.hoisted(() => ({
  hookState: {
    effects: [] as Array<() => void | (() => void)>,
    refs: [] as Array<{ current: unknown }>,
    refIndex: 0,
    states: [] as unknown[],
    stateIndex: 0,
  },
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (cb) => { hookState.effects.push(cb); },
    useCallback: (cb) => cb,
    useRef: (init) => {
      const idx = hookState.refIndex++;
      if (!hookState.refs[idx]) hookState.refs[idx] = { current: init };
      return hookState.refs[idx];
    },
  };
});

vi.mock('@/shell/PlayerProvider', () => ({
  usePlayer: vi.fn(),
}));

vi.mock('@/features/playback/audio', () => ({
  audioEngine: {
    setGain: vi.fn(), setVolume: vi.fn(), dispose: vi.fn(),
    // the graph wires (idempotently) at play start — see usePlayback
    connect: vi.fn(), resume: vi.fn(),
  },
}));

import { usePlayer } from '@/shell/PlayerProvider';
import { audioEngine } from '@/features/playback/audio';
import { usePlayback } from '@/features/playback/usePlayback';
import { PlaybackEngine, type AudioTrack } from '@/domain/playback/engine';
import { createFakeAudioElement, createFakeGraph } from '@/domain/playback/test-doubles';
import { Backbone } from '@/app/backbone';
import { __setBackboneForTests } from '@/app/instance';
import { QueueStore } from '@/domain/playback/queue-store';

// `window.freeplayer` is a runtime-injected shim whose methods are `unknown`
// behind an index signature. These tests drive the two session calls directly,
// so describe the subset they use and keep one reference to the same object
// (assignments still land on the shim, so runtime behaviour is unchanged).
type FreeplayerHost = {
  playStart: (trackId: number) => Promise<number | boolean | null>;
  playEnd: (snapshot: unknown) => Promise<unknown>;
};

const fp = window.freeplayer as unknown as FreeplayerHost;

// The fake <audio> element is a plain object cast to HTMLAudioElement by the
// test double; this file reads and replaces `duration` and `play`, so restate
// those two members with the mock-friendly types it actually uses.
type FakeAudio = Omit<HTMLAudioElement, 'duration' | 'play'> & {
  duration: number;
  play: Mock<() => Promise<void>>;
};

// `audioEngine` is replaced by the vi.mock factory above with vi.fn() stand-ins;
// the imported binding is typed as the real class, so mirror only the mocked
// members here to reach their mock helpers.
type AudioEngineTestDouble = {
  setGain: Mock;
  setVolume: Mock;
  dispose: Mock;
  connect: Mock;
  resume: Mock;
};

const audioEngineMock = audioEngine as unknown as AudioEngineTestDouble;

type BackboneClient = ConstructorParameters<typeof Backbone>[0]['client'];

// PlaybackEngine.play() requires an AudioTrack; the accounting tests only need
// the two fields the engine reads, and the rest stay undefined as before.
const engineTrack = { id: 1, file_path: '/x/a.flac' } as unknown as AudioTrack;

function reset() {
  hookState.effects = [];
  hookState.refs = [];
  hookState.refIndex = 0;
  hookState.states = [];
  hookState.stateIndex = 0;
  audioEngineMock.setGain.mockClear();
  audioEngineMock.setVolume.mockClear();
  audioEngineMock.dispose.mockClear();
  audioEngineMock.connect.mockClear();
  audioEngineMock.resume.mockClear();
}

function makeAudio(): FakeAudio {
  const handle = createFakeAudioElement();
  const audio = handle.element as unknown as FakeAudio;
  audio.duration = 100;
  const play = audio.play.bind(audio);
  audio.play = vi.fn(() => play());
  return audio;
}

interface MountOptions {
  audio?: FakeAudio;
  state?: Record<string, unknown>;
}

let handlers;
let engine;
function mount(overrides: MountOptions = {}) {
  reset();
  const audio = overrides.audio || makeAudio();
  const player = {
    state: overrides.state || {
      tracks, queue: tracks, queueIndex: 0, playMode: 'sequential',
      shuffledQueue: [], volume: 0.8, isPlaying: false, currentTrack: null,
    },
    dispatch: vi.fn(),
    audioRef: { current: audio },
    currentTrackRef: { current: null },
  };
  // `usePlayer` is mocked with vi.fn() above; the imported binding is typed as
  // the real hook, so go through its mock helper.
  (usePlayer as unknown as { mockReturnValue: (value: unknown) => void }).mockReturnValue(player);
  // A fresh engine per mount: the real one is a process-lifetime singleton, so
  // sharing it across tests would leak session and event-listener state.
  const graph = createFakeGraph();
  const bridge = {
    playStart: async (id) => (fp?.playStart ? fp.playStart(id) : null),
    playEnd: async (snapshot) => (fp?.playEnd ? fp.playEnd(snapshot) : null),
  };
  engine = new PlaybackEngine({ createElement: () => audio, bridge, graph: graph.graph });
  const backbone = new Backbone({
    client: { invoke: vi.fn(async () => null), subscribe: vi.fn(() => () => {}), available: false } as unknown as BackboneClient,
    engine,
    queue: new QueueStore(),
    ownPushSubscription: false,
    autoAdvance: false,
  });
  __setBackboneForTests(backbone);
  handlers = usePlayback();
  return { audio, dispatch: player.dispatch, player, engine, graph, backbone };
}

async function flush(times = 3) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  fp.playStart = vi.fn(async () => 1);
  fp.playEnd = vi.fn(async () => {});
});

describe('usePlayback session lifecycle', () => {
  it('wires the audio graph before play() so the EQ is in every play path', async () => {
    const calls: string[] = [];
    const audio = makeAudio();
    const mounted = mount({ audio });
    const connect = mounted.graph.graph.connect.bind(mounted.graph.graph);
    mounted.graph.graph.connect = (element: HTMLAudioElement) => { calls.push('connect'); return connect(element); };
    audio.play.mockImplementation(async () => { calls.push('play'); });
    await handlers.playTrack(tracks[0]);
    // connect must precede play: routing a playing element into the graph
    // mid-flight audibly hiccups (and the EQ would otherwise be bypassed
    // in views without a mounted visualizer).
    expect(calls).toEqual(['connect', 'play']);
  });

  it('playTrack ends the previous session before starting a new one', async () => {
    fp.playStart = vi.fn(async () => 42);
    mount();
    await handlers.playTrack(tracks[0]);
    expect(fp.playStart).toHaveBeenCalledWith(1);
    await handlers.playTrack(tracks[1]);
    expect(fp.playEnd).toHaveBeenCalledTimes(1);
    expect(fp.playEnd).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 42 }));
    expect(fp.playStart).toHaveBeenLastCalledWith(2);
  });

  it('serializes rapid playTrack calls so no session is left open', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    fp.playStart = vi.fn(async (id) => {
      if (id === tracks[0].id) await gate;
      return id;
    });
    mount();
    const p1 = handlers.playTrack(tracks[0]);
    const p2 = handlers.playTrack(tracks[1]);
    release();
    await Promise.all([p1, p2]);
    // Both rapid calls must end up with exactly one playEnd for the session
    // the first call opened — never zero (the pre-fix leak) nor two.
    expect(fp.playEnd).toHaveBeenCalledTimes(1);
    expect(fp.playEnd).toHaveBeenCalledWith(expect.objectContaining({ sessionId: tracks[0].id }));
    expect(fp.playStart).toHaveBeenNthCalledWith(1, tracks[0].id);
    expect(fp.playStart).toHaveBeenNthCalledWith(2, tracks[1].id);
  });

  it('closes the previous session even when audio.play() rejects', async () => {
    fp.playStart = vi.fn(async () => 7);
    const audio = makeAudio();
    mount({ audio });
    await handlers.playTrack(tracks[0]);
    audio.play = vi.fn(async () => { throw new Error('NotAllowedError'); });
    await handlers.playTrack(tracks[1]);
    // Previous session closed exactly once; the failed track never started
    expect(fp.playEnd).toHaveBeenCalledTimes(1);
    expect(fp.playEnd).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 7 }));
    expect(fp.playStart).toHaveBeenCalledTimes(1);
  });

  it('follows the engine after a rejected play and keeps the error surfaced', async () => {
    // Regression: on a failed start the hook only set the error, so currentTrack
    // stayed on the previous track while the engine had already adopted the
    // attempted one — the player bar/library row disagreed with the engine.
    // Transport state now lives in Backbone.player, so that is what must agree.
    const audio = makeAudio();
    const { backbone } = mount({
      audio,
      state: {
        tracks, queue: tracks, queueIndex: 0, playMode: 'sequential',
        shuffledQueue: [], volume: 0.8, isPlaying: true, currentTrack: tracks[0],
      },
    });
    audio.play = vi.fn(async () => { throw new Error('NotSupportedError'); });

    await handlers.playTrack(tracks[2]);

    const player = backbone.player.getState();
    // The engine really does hold the attempted track (it is assigned before
    // audio.play() is awaited), so that is what the player store reports.
    expect(player.track).toMatchObject({ id: tracks[2].id, title: tracks[2].title });
    expect(player.status).toBe('error');
    expect(player.error).toMatchObject({
      message: 'NotSupportedError',
      trackId: tracks[2].id,
    });
  });

  it('closes the current session on unmount', async () => {
    fp.playStart = vi.fn(async () => 9);
    mount();
    await handlers.playTrack(tracks[0]);
    // Effect order changes as the hook grows; unmount runs every cleanup.
    for (const effect of hookState.effects) {
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanup();
    }
    await flush();
    expect(fp.playEnd).toHaveBeenCalledTimes(1);
    expect(fp.playEnd).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 9 }));
    // The engine is a process-lifetime singleton: unmounting the UI must NOT
    // tear down the audio graph (a StrictMode/HMR remount would lose playback).
    expect(audioEngine.dispose).not.toHaveBeenCalled();
  });
});

describe('usePlayback empty transport', () => {
  it('starts the first track instead of resuming an element with no src', async () => {
    fp.playStart = vi.fn(async () => 7);
    const { audio, dispatch } = mount({ state: {
      tracks, queue: [], queueIndex: -1, playMode: 'sequential',
      shuffledQueue: [], volume: 0.8, isPlaying: false, currentTrack: null,
    } });
    handlers.togglePlayPause();
    await flush();
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_QUEUE', payload: tracks });
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_QUEUE_INDEX', payload: 0 });
    expect(audio.src).toBe('media://path-A');
    expect(fp.playStart).toHaveBeenCalledWith(tracks[0].id);
  });

  it('does nothing for an empty library (no rejected play)', () => {
    const { audio } = mount({ state: {
      tracks: [], queue: [], queueIndex: -1, playMode: 'sequential',
      shuffledQueue: [], volume: 0.8, isPlaying: false, currentTrack: null,
    } });
    handlers.togglePlayPause();
    expect(audio.play).not.toHaveBeenCalled();
  });
});

describe('usePlayback volume', () => {
  it('clamps out-of-range input and rejects non-finite input', async () => {
    const { dispatch, engine } = mount();
    handlers.handleVolumeChange(1.7);
    expect(engine.currentVolume).toBe(1);
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_VOLUME', payload: 1 });
    handlers.handleVolumeChange(-0.5);
    expect(engine.currentVolume).toBe(0);
    handlers.handleVolumeChange(NaN);
    expect(engine.currentVolume).toBe(0); // NaN rejected, previous value kept
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

describe('usePlayback next/prev wiring (real logic from playQueue)', () => {
  it('handleNext dispatches the next index and plays that track', async () => {
    fp.playStart = vi.fn(async () => 1);
    const { dispatch, audio } = mount();
    handlers.handleNext();
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_QUEUE_INDEX', payload: 1 });
    await flush();
    expect(audio.src).toBe('media://path-B');
    expect(fp.playStart).toHaveBeenCalledWith(tracks[1].id);
  });

  it('handleNext in repeat-one replays through the session lifecycle', async () => {
    const playStartMock = vi.fn(async () => 5);
    fp.playStart = playStartMock;
    const { dispatch, audio } = mount({ state: {
      tracks, queue: tracks, queueIndex: 1, playMode: 'repeat-one',
      shuffledQueue: [], volume: 0.8, isPlaying: false, currentTrack: tracks[1],
    } });
    await handlers.playTrack(tracks[1]);
    // Keep the vi.fn() handles in locals: the typed shim methods are plain
    // functions, so their mock helpers are only reachable through the handles.
    const playEndMock = vi.fn(async () => {});
    fp.playEnd = playEndMock;
    playStartMock.mockClear();
    handlers.handleNext();
    await flush();
    // The loop must open a NEW session and close the previous one, otherwise a
    // looping track is recorded as a single session that grows without bound.
    expect(playEndMock).toHaveBeenCalled();
    expect(playStartMock).toHaveBeenCalledWith(tracks[1].id);
    expect(audio.src).toBe('media://path-B');
    expect(dispatch).not.toHaveBeenCalledWith({ type: 'SET_QUEUE_INDEX', payload: expect.anything() });
  });

  it('handlePrev restarts the track when more than 3s elapsed', () => {
    const { dispatch, audio } = mount();
    audio.currentTime = 5;
    handlers.handlePrev();
    expect(audio.currentTime).toBe(0);
    expect(dispatch).not.toHaveBeenCalledWith({ type: 'SET_QUEUE_INDEX', payload: expect.anything() });
  });

  it('handlePrev dispatches the previous index when restarting is not needed', async () => {
    fp.playStart = vi.fn(async () => 1);
    const { dispatch } = mount();
    handlers.handlePrev(); // queueIndex 0 → wraps to last track
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_QUEUE_INDEX', payload: 3 });
    await flush();
    expect(fp.playStart).toHaveBeenCalledWith(tracks[3].id);
  });
});

// ── domain PlaybackEngine listening accounting ──
// The engine now ships as the backbone implementation; these cases drive it
// through the real media events (play/pause/timeupdate) with an injected clock
// instead of poking private fields, so they check the production path.
describe('PlaybackEngine listening accounting', () => {
  function engineWithAudio(duration = 180) {
    const handle = createFakeAudioElement();
    handle.setDuration(duration);
    let clock = 0;
    const graph = createFakeGraph();
    const bridge = {
      playStart: vi.fn(async () => 77),
      playEnd: vi.fn(async () => {}),
    };
    const engine = new PlaybackEngine({
      createElement: () => handle.element,
      bridge,
      graph: graph.graph,
      now: () => clock,
    });
    return { engine, handle, bridge, advance: (ms) => { clock += ms; } };
  }

  it('does not count paused time as listening time', async () => {
    const { engine, handle, advance } = engineWithAudio(180);
    await engine.play(engineTrack);

    advance(90_000);
    handle.element.currentTime = 90;
    handle.dispatch('timeupdate');
    engine.pause(); // pause closes the segment
    advance(300_000); // wall clock passes while paused
    engine.resume();
    advance(90_000);
    handle.element.currentTime = 180;
    handle.dispatch('timeupdate');

    const snap = engine.sessionSnapshot();
    expect(snap.durationSeconds).toBeGreaterThanOrEqual(179);
    expect(snap.durationSeconds).toBeLessThanOrEqual(181);
    expect(snap.playPercentage).toBe(100);
  });

  it('reports the furthest position reached, so a skip scores low', async () => {
    const { engine, handle, advance } = engineWithAudio(180);
    await engine.play(engineTrack);
    advance(600_000); // 10 minutes of wall clock
    handle.element.currentTime = 8; // ...but only 8s in
    handle.dispatch('timeupdate');

    const snap = engine.sessionSnapshot();
    expect(snap.playPercentage).toBe(4); // 8/180
    expect(snap.durationSeconds).toBeLessThan(700); // not the whole wall clock
  });

  it('does not lower the percentage when the listener seeks backwards', async () => {
    const { engine, handle } = engineWithAudio(180);
    await engine.play(engineTrack);
    handle.element.currentTime = 120;
    handle.dispatch('timeupdate');
    engine.seek(10);

    expect(engine.sessionSnapshot().playPercentage).toBe(Math.round((120 / 180) * 100));
  });

  it('closes the previous session when the same track is replayed', async () => {
    const { engine, bridge } = engineWithAudio(180);
    await engine.play(engineTrack);
    await engine.play(engineTrack);
    expect(bridge.playEnd).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 77 }));
    expect(bridge.playStart).toHaveBeenCalledTimes(2);
  });
});
