// The silent-output bug: after the system's audio device is taken away (another
// app, a call, a device change), WebKit keeps the media element advancing while
// the AudioContext stops rendering. Nothing throws, nothing pauses, the UI says
// "playing" and the user hears nothing — forever.
//
// Two failure modes are covered here:
//   1. The context is 'interrupted'/'suspended'. connect() used to return the
//      cached analyser without asking it to resume, and resume() gave up after
//      one attempt on Safari's 'interrupted' state.
//   2. The context never comes back. A MediaElementAudioSourceNode can be
//      created once per element, so the only cure is a new element + context:
//      PlaybackEngine detects the stalled clock and rebuilds the pipeline while
//      keeping the source, position and play state.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AudioEngine, audioEngine } from '@/features/playback/audio';
import { PlaybackEngine, mediaSrcFor } from '@/features/playback/engine';

function makeElement() {
  const listeners = new Map();
  const el = {
    src: '',
    volume: 1,
    currentTime: 0,
    duration: 100,
    paused: true,
    error: null,
    addEventListener: vi.fn((type, cb) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    }),
    removeEventListener: vi.fn((type, cb) => { listeners.get(type)?.delete(cb); }),
    play: vi.fn(async () => { el.paused = false; }),
    pause: vi.fn(() => { el.paused = true; }),
    emit(type) {
      for (const cb of listeners.get(type) || []) cb({ type });
    },
  };
  return el;
}

const track = { id: 9, title: 'Song', file_path: '/lib/song.flac', loudness_lufs: null };

beforeEach(() => {
  // The graph singleton is shared across cases in this file: start each one
  // from a clean, closed context.
  audioEngine.dispose();
});

afterEach(() => {
  audioEngine.dispose();
  vi.useRealTimers();
});

describe('AudioEngine contexts that are not running', () => {
  it('connect() resumes (and does not just return) an interrupted wired context', () => {
    const engine = new AudioEngine();
    const el = makeElement();
    const first = engine.connect(el);
    engine.ctx.state = 'interrupted';
    const resume = vi.spyOn(engine, 'resume');

    const second = engine.connect(el);

    expect(second).toBe(first);
    expect(resume).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it('resume() keeps retrying the non-standard interrupted state', async () => {
    vi.useFakeTimers();
    const engine = new AudioEngine();
    engine.connect(makeElement());
    const ctx = engine.ctx;
    ctx.state = 'interrupted';
    const resume = vi.fn(() => Promise.resolve());
    ctx.resume = resume;

    engine.resume();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(resume.mock.calls.length).toBeGreaterThan(1);

    // Recovery stops the retry chain and clears the "needs rebuild" flag.
    ctx.state = 'running';
    vi.advanceTimersByTime(300);
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.recoveryNeeded).toBe(false);
    engine.dispose();
  });

  it('a statechange to interrupted asks the context to resume', () => {
    const engine = new AudioEngine();
    engine.connect(makeElement());
    const ctx = engine.ctx;
    ctx.state = 'interrupted';
    const resume = vi.spyOn(engine, 'resume');

    ctx.emitStateChange('interrupted');

    expect(resume).toHaveBeenCalled();
    ctx.state = 'running';
    engine.dispose();
    vi.clearAllTimers();
  });

  it('a capture-once element is never re-wired once another element owns the graph', () => {
    const engine = new AudioEngine();
    const elA = makeElement();
    const elB = makeElement();
    engine.connect(elA);
    const live = engine.connect(elB);
    const createSource = vi.spyOn(engine.ctx, 'createMediaElementSource');

    // A stale view (visualiser unmounted during a rebuild) still calls
    // connect() with the old element; attempting to capture it again would
    // throw and take the live graph down with it.
    const result = engine.connect(elA);

    expect(createSource).not.toHaveBeenCalled();
    expect(result).toBe(live);
    expect(engine.isElementBurnt(elA)).toBe(true);
    expect(engine.isConnectedTo(elB)).toBe(true);
    engine.dispose();
  });
});

describe('PlaybackEngine output recovery', () => {
  function makeEngine() {
    const first = makeElement();
    const created = [makeElement(), makeElement()];
    const createElement = vi.fn(() => created.shift() || makeElement());
    const bridge = { playStart: vi.fn(async () => 5), playEnd: vi.fn(async () => {}) };
    const engine = new PlaybackEngine({ audio: first, bridge, createElement });
    return { engine, first, createElement };
  }

  it('rebuilds element + context when the element advances but the context clock does not', async () => {
    const { engine, first, createElement } = makeEngine();
    engine.bind();
    const events = [];
    engine.subscribe((type, payload) => events.push({ type, payload }));

    await engine.play(track);
    engine._health.lastElementTime = 0;
    engine._health.lastContextTime = 0;
    first.currentTime = 10;
    first.paused = false;
    // The context is officially 'running' yet its clock is frozen: exactly the
    // WebKit signature of an output path that is no longer rendering.
    audioEngine.ctx.currentTime = 0;
    engine._healthTick();
    expect(engine.audio).toBe(first);

    first.currentTime = 11;
    engine._healthTick(); // second consecutive bad sample
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(createElement).toHaveBeenCalledTimes(1);
    const replacement = engine.audio;
    expect(replacement).not.toBe(first);
    expect(replacement.src).toBe(mediaSrcFor(track.file_path));
    expect(replacement.currentTime).toBe(11);
    expect(replacement.play).toHaveBeenCalled();
    expect(events.some((e) => e.type === 'audioelement' && e.payload === replacement)).toBe(true);
    expect(events.some((e) => e.type === 'outputRecovered')).toBe(true);
    expect(audioEngine.isConnectedTo(replacement)).toBe(true);
    engine.dispose();
  });

  it('does not rebuild while paused', async () => {
    const { engine, first } = makeEngine();
    engine.bind();
    await engine.play(track);
    engine.audio.paused = true;
    engine._health.stalls = 1;
    engine._healthTick();
    expect(engine.audio).toBe(first);
    expect(engine._healthTimer).toBeNull();
    engine.dispose();
  });

  it('stops after the rebuild budget and reports the loss instead of looping', () => {
    const { engine, first } = makeEngine();
    engine.audio.paused = false;
    engine._health.rebuilds = 1_000;
    engine._health.lastRebuildAt = 0;
    const events = [];
    engine.subscribe((type, payload) => events.push({ type, payload }));

    engine._requestRecovery('context-interrupted');

    expect(engine.audio).toBe(first);
    expect(events.map((e) => e.type)).toContain('outputLost');
    engine.dispose();
  });

  it('a non-forced native request is a no-op while the context is healthy', async () => {
    const { engine, first } = makeEngine();
    engine.bind();
    await engine.play(track);
    engine.requestRecovery('interruption-ended');
    expect(engine._recoveryTimer).toBeNull();
    expect(engine.audio).toBe(first);
    engine.dispose();
  });

  it('a forced route-change request rebuilds even when the context reports running', async () => {
    // The bug's signature: WebKit says 'running', the clock even advances, and
    // the audio unit is bound to a device that is no longer audible (another
    // app took exclusive access, or the default output changed). The state flag
    // cannot be trusted after an output-route event, so the shell asks for a
    // forced rebuild.
    vi.useFakeTimers();
    const { engine, first } = makeEngine();
    engine.bind();
    await engine.play(track);
    engine.audio.paused = false;
    expect(audioEngine.state).toBe('running');

    engine.requestRecovery('output-device', { force: true });
    expect(engine.audio).toBe(first);

    vi.advanceTimersByTime(1300);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.audio).not.toBe(first);
    engine.dispose();
  });

  it('a native interruption hook resumes first and rebuilds only if resume failed', async () => {
    vi.useFakeTimers();
    const { engine, first } = makeEngine();
    engine.bind();
    await engine.play(track);
    engine.audio.paused = false;
    audioEngine.ctx.state = 'interrupted';

    engine.requestRecovery('session');
    expect(engine.audio).toBe(first); // not immediate: a resume may suffice

    vi.advanceTimersByTime(1300);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.audio).not.toBe(first);
    engine.dispose();
  });
});
