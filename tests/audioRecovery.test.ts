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

// Structural view of the engine's AudioContext as this suite drives it: the
// tests replace `state`/`resume` and reach for the adapter's own
// `emitStateChange` hook, none of which are writable on the lib.dom type.
type ContextView = {
  state: string;
  resume: () => Promise<void>;
  emitStateChange: (state?: string) => void;
};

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
  // The doubles stand in for a media element; production only touches the
  // subset declared above, so the cast is structural rather than a lie.
  return el as unknown as HTMLAudioElement;
}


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
    (engine.ctx as unknown as ContextView).state = 'interrupted';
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
    const ctx = engine.ctx as unknown as ContextView;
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
    const ctx = engine.ctx as unknown as ContextView;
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
    const createSource = vi.spyOn(engine.ctx!, 'createMediaElementSource');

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
