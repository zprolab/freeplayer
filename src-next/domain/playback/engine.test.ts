import { afterEach, describe, expect, it, vi } from 'vitest';

import { PlaybackEngine, type PlaybackEvent } from '@next/domain/playback/engine';
import {
  createFakeAudioElement,
  createFakeGraph,
  createRecordingSessionBridge,
  makeTrack,
  type FakeAudioElementHandle,
  type FakeGraphHarness,
  type RecordingSessionBridge,
} from '@next/domain/playback/test-doubles';

interface Harness {
  engine: PlaybackEngine;
  audio: FakeAudioElementHandle;
  graph: FakeGraphHarness;
  sessions: ReturnType<typeof createRecordingSessionBridge> & { bridge: RecordingSessionBridge };
  events: PlaybackEvent[];
  now: { value: number };
}

function setup(options: { elements?: FakeAudioElementHandle[] } = {}): Harness {
  const elements = options.elements ?? [createFakeAudioElement()];
  const audio = elements[0] as FakeAudioElementHandle;
  const graph = createFakeGraph();
  const sessions = createRecordingSessionBridge();
  const now = { value: 1_000_000 };
  let nextElement = 0;
  const engine = new PlaybackEngine({
    createElement: () => {
      const element = elements[nextElement] ?? createFakeAudioElement();
      nextElement += 1;
      return element.element;
    },
    graph: graph.graph,
    bridge: sessions.bridge,
    now: () => now.value,
    mediaSrc: (filePath) => `test://${encodeURIComponent(filePath)}`,
    health: { intervalMs: 10_000, stalls: 2, cooldownMs: 0, maxRebuilds: 3, externalRecoveryDelayMs: 0 },
  });
  const events: PlaybackEvent[] = [];
  engine.subscribe((event) => events.push(event));
  return { engine, audio, graph, sessions, events, now };
}

const track = makeTrack({ id: 1, duration: 200 });

function dispose(harness: Harness): void {
  harness.engine.dispose();
}

describe('PlaybackEngine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('plays a track through the graph and opens a play session', async () => {
    const h = setup();
    await h.engine.play(track);

    expect(h.audio.element.src).toBe('test://%2Fmusic%2Fsong.flac');
    expect(h.engine.paused).toBe(false);
    expect(h.sessions.starts).toEqual([1]);
    expect(h.events).toContainEqual({ type: 'playing', value: true });
    expect(h.engine.analyser).not.toBeNull();
    expect(h.graph.context().state).toBe('running');
    dispose(h);
  });

  it('rejects a failed start without opening a session', async () => {
    const h = setup();
    h.audio.failNextPlay('decode refused');
    await expect(h.engine.play(track)).rejects.toThrow('decode refused');
    expect(h.sessions.starts).toEqual([]);
    expect(h.engine.trackId).toBe(1);
    expect(h.events.some((event) => event.type === 'playing')).toBe(false);
    dispose(h);
  });

  it('closes the previous session when switching tracks', async () => {
    const h = setup();
    await h.engine.play(track);
    h.audio.setDuration(200);
    h.audio.advance(50);
    h.audio.advance(1);
    await h.engine.play(makeTrack({ id: 2, title: 'Second' }));

    expect(h.sessions.starts).toEqual([1, 2]);
    expect(h.sessions.ends).toHaveLength(1);
    expect(h.sessions.ends[0]?.sessionId).toBe(1);
    expect(h.sessions.ends[0]?.playPercentage).toBe(26);
    expect(h.engine.trackId).toBe(2);
    dispose(h);
  });

  it('emits time at whole-second granularity only', async () => {
    const h = setup();
    await h.engine.play(track);
    h.audio.setDuration(200);
    h.audio.advance(0.4);
    h.audio.advance(0.4);
    h.audio.advance(0.5);
    const times = h.events.filter((event) => event.type === 'time');
    expect(times).toHaveLength(2);
    dispose(h);
  });

  it('reports pause and resume through the playing event', async () => {
    const h = setup();
    await h.engine.play(track);
    h.engine.pause();
    expect(h.engine.paused).toBe(true);
    expect(h.events).toContainEqual({ type: 'playing', value: false });

    h.engine.resume();
    await vi.waitFor(() => expect(h.engine.paused).toBe(false));
    expect(h.events.filter((event) => event.type === 'playing' && event.value)).toHaveLength(2);
    dispose(h);
  });

  it('clamps seek positions and emits media failures with track identity', async () => {
    const h = setup();
    await h.engine.play(track);
    h.engine.seek(-5);
    expect(h.engine.currentTime).toBe(0);
    h.engine.seek(42);
    expect(h.engine.currentTime).toBe(42);

    h.audio.triggerError(4);
    expect(h.events).toContainEqual({
      type: 'failed',
      failure: expect.objectContaining({
        code: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
        trackId: 1,
        trackTitle: 'Song',
      }),
    });
    dispose(h);
  });

  it('accounts for listening time and reports the session on unmount', async () => {
    const h = setup();
    await h.engine.play(track);
    h.audio.setDuration(200);
    h.audio.advance(100);
    h.now.value += 5_000;
    const snapshot = await h.engine.closeSessionOnUnmount();
    expect(snapshot).toEqual({ sessionId: 1, durationSeconds: 5, playPercentage: 50 });
    expect(h.sessions.ends[0]?.playPercentage).toBe(50);
    dispose(h);
  });

  it('applies loudness normalization / replaygain to the graph gain', async () => {
    const h = setup();
    h.engine.setNormalization({ enabled: true, targetDb: -18 });
    const loud = makeTrack({ id: 1, loudness_lufs: -20, loudness_peak: null });
    expect(h.engine.gainForTrack(loud)).toEqual({ gainDb: 2, source: 'dynamic' });

    await h.engine.play(loud);
    const gain = h.graph.context().gains[0];
    expect(gain?.gain.value).toBeCloseTo(Math.pow(10, 2 / 20), 5);

    const tagged = makeTrack({ id: 3, replaygain_gain: -4, loudness_lufs: null });
    expect(h.engine.gainForTrack(tagged)).toEqual({ gainDb: -4, source: 'tag' });
    dispose(h);
  });

  it('applies an EQ curve that was set before the graph existed', async () => {
    const h = setup();
    h.engine.applyEq([6, 0, 0, 0, 0, 0, 0, 0, 0, 0], true);
    await h.engine.play(track);
    expect(h.graph.context().filters[0]?.gain.value).toBe(6);
    h.engine.applyEq([1, 1, 1, 1, 1, 1, 1, 1, 1, 1], false);
    expect(h.graph.context().filters[0]?.gain.value).toBe(0);
    dispose(h);
  });

  it('rebuilds the pipeline on forced recovery, restoring source and position', async () => {
    const elements = [createFakeAudioElement(), createFakeAudioElement()];
    const h = setup({ elements });
    await h.engine.play(track);
    h.audio.setDuration(200);
    h.audio.advance(12);

    h.engine.requestRecovery('output-device-changed', { force: true });
    await vi.waitFor(() => expect(h.events.some((event) => event.type === 'outputRecovered')).toBe(true));

    const replacement = elements[1] as FakeAudioElementHandle;
    expect(h.engine.audio).toBe(replacement.element);
    expect(replacement.element.src).toBe('test://%2Fmusic%2Fsong.flac');
    expect(replacement.element.currentTime).toBe(12);
    expect(replacement.element.volume).toBe(1);
    expect(h.graph.contexts.length).toBeGreaterThanOrEqual(2);
    dispose(h);
  });

  it('disposes element listeners and closes the graph', async () => {
    const h = setup();
    await h.engine.play(track);
    h.engine.dispose();
    expect(h.audio.listenerCount()).toBe(0);
    expect(h.graph.graph.state).toBe('closed');
  });

  it('does not report a session when playStart returned no id', async () => {
    const audio = createFakeAudioElement();
    const graph = createFakeGraph();
    const end = vi.fn(async () => true);
    const engine = new PlaybackEngine({
      createElement: () => audio.element,
      graph: graph.graph,
      bridge: { playStart: async () => false, playEnd: end },
      mediaSrc: (path) => `test://${encodeURIComponent(path)}`,
    });
    await engine.play(track);
    expect(engine.sessionSnapshot().sessionId).toBeNull();
    await engine.closeSession();
    expect(end).not.toHaveBeenCalled();
    engine.dispose();
  });
});
