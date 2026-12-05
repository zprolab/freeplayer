// Test doubles for the playback domain: a fake <audio> element, a fake Web
// Audio context, and recording session bridge. Imported only by tests; not part
// of the shipped bundle.

import type { Track } from '@next/contract/models';

import { AudioGraph, type AudioContextLike, type AnalyserLike, type BiquadFilterLike, type GainNodeLike } from './graph';

class FakeParam {
  value = 0;
  targets: Array<{ target: number; time: number; constant: number }> = [];

  cancelScheduledValues(): void {
    // no-op: tests assert on targets only
  }

  setTargetAtTime(target: number, time: number, constant: number): void {
    this.value = target;
    this.targets.push({ target, time, constant });
  }
}

class FakeNode {
  connections: FakeNode[] = [];

  connect(node: FakeNode): void {
    this.connections.push(node);
  }

  disconnect(): void {
    this.connections = [];
  }
}

export class FakeAnalyser extends FakeNode implements AnalyserLike {
  fftSize = 8192;
  frequencyBinCount = 4096;
  smoothingTimeConstant = 0;
  minDecibels = -90;
  maxDecibels = -10;
}

export class FakeGain extends FakeNode implements GainNodeLike {
  gain = new FakeParam();
}

export class FakeFilter extends FakeNode implements BiquadFilterLike {
  type = 'peaking';
  frequency = new FakeParam();
  Q = new FakeParam();
  gain = new FakeParam();
}

export class FakeAudioContext implements AudioContextLike {
  state: AudioContextState | 'interrupted' = 'suspended';
  currentTime = 0;
  destination = new FakeNode();
  readonly analysers: FakeAnalyser[] = [];
  readonly gains: FakeGain[] = [];
  readonly filters: FakeFilter[] = [];
  readonly sources: FakeNode[] = [];
  readonly listeners = new Map<string, Array<() => void>>();
  closed = false;

  createAnalyser(): FakeAnalyser {
    const analyser = new FakeAnalyser();
    this.analysers.push(analyser);
    return analyser;
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  createBiquadFilter(): FakeFilter {
    const filter = new FakeFilter();
    this.filters.push(filter);
    return filter;
  }

  createMediaElementSource(): FakeNode {
    const source = new FakeNode();
    this.sources.push(source);
    return source;
  }

  resume(): Promise<void> {
    if (this.state !== 'closed') this.state = 'running';
    for (const listener of this.listeners.get('statechange') ?? []) listener();
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.state = 'closed';
    this.closed = true;
    return Promise.resolve();
  }

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
}

export interface FakeAudioElementHandle {
  element: HTMLAudioElement;
  setDuration(duration: number): void;
  advance(seconds: number): void;
  failNextPlay(message?: string): void;
  failPlayAlways(message?: string): void;
  triggerError(code: number, message?: string): void;
  dispatch(type: string): void;
  listenerCount(): number;
}

/** Minimal HTMLAudioElement good enough for the engine: src/currentTime/
 *  duration/paused/volume/muted/error plus media events. */
export function createFakeAudioElement(): FakeAudioElementHandle {
  const listeners = new Map<string, Set<(event?: Event) => void>>();
  interface MutableAudio {
    src: string;
    currentTime: number;
    duration: number;
    paused: boolean;
    volume: number;
    muted: boolean;
    error: null | { code: number; message: string };
    play: () => Promise<void>;
    pause: () => void;
    addEventListener: (type: string, listener: (event?: Event) => void) => void;
    removeEventListener: (type: string, listener: (event?: Event) => void) => void;
  }
  const element: MutableAudio = {
    src: '',
    currentTime: 0,
    duration: 0,
    paused: true,
    volume: 1,
    muted: false,
    error: null as null | { code: number; message: string },
    play: (): Promise<void> => {
      if (playFailure !== null) {
        const message = playFailure;
        playFailure = null;
        return Promise.reject(new Error(message));
      }
      element.paused = false;
      dispatch('play');
      return Promise.resolve();
    },
    pause: (): void => {
      if (element.paused) return;
      element.paused = true;
      dispatch('pause');
    },
    addEventListener: (type: string, listener: (event?: Event) => void): void => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: (event?: Event) => void): void => {
      listeners.get(type)?.delete(listener);
    },
  };

  let playFailure: string | null = null;

  const dispatch = (type: string): void => {
    for (const listener of listeners.get(type) ?? []) listener();
  };

  return {
    element: element as unknown as HTMLAudioElement,
    setDuration(duration: number): void {
      element.duration = duration;
      dispatch('durationchange');
    },
    advance(seconds: number): void {
      element.currentTime += seconds;
      dispatch('timeupdate');
    },
    failNextPlay(message = 'play() rejected'): void {
      playFailure = message;
    },
    failPlayAlways(message = 'play() rejected'): void {
      element.play = () => Promise.reject(new Error(message));
    },
    triggerError(code: number, message = ''): void {
      element.error = { code, message };
      dispatch('error');
    },
    dispatch,
    listenerCount(): number {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

export interface FakeGraphHarness {
  graph: AudioGraph;
  contexts: FakeAudioContext[];
  context(): FakeAudioContext;
}

/** AudioGraph backed by a fresh FakeAudioContext per context creation (so a
 *  pipeline rebuild exercises a truly new context). */
export function createFakeGraph(): FakeGraphHarness {
  const contexts: FakeAudioContext[] = [];
  const graph = new AudioGraph({
    createContext: () => {
      const context = new FakeAudioContext();
      contexts.push(context);
      return context;
    },
    resumeRetries: 0,
  });
  return {
    graph,
    contexts,
    context(): FakeAudioContext {
      const last = contexts[contexts.length - 1];
      if (last === undefined) throw new Error('no audio context created yet');
      return last;
    },
  };
}

export interface RecordingSessionBridge {
  playStart(trackId: number): Promise<number>;
  playEnd(snapshot: { sessionId: number | null; durationSeconds: number; playPercentage: number }): Promise<unknown>;
}

export function createRecordingSessionBridge(): {
  bridge: RecordingSessionBridge;
  starts: number[];
  ends: Array<{ sessionId: number | null; durationSeconds: number; playPercentage: number }>;
} {
  const starts: number[] = [];
  const ends: Array<{ sessionId: number | null; durationSeconds: number; playPercentage: number }> = [];
  return {
    starts,
    ends,
    bridge: {
      playStart: async (trackId: number) => {
        starts.push(trackId);
        return starts.length;
      },
      playEnd: async (snapshot) => {
        ends.push(snapshot);
        return true;
      },
    },
  };
}

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 1,
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    track_number: 1,
    disc_number: null,
    genre: null,
    year: 2026,
    duration: 200,
    file_path: '/music/song.flac',
    file_name: 'song.flac',
    file_size: 100,
    file_format: 'flac',
    bitrate: 900,
    sample_rate: 44100,
    channels: 2,
    cover_path: null,
    replaygain_gain: 0,
    replaygain_peak: 0,
    loudness_lufs: null,
    loudness_peak: null,
    loudness_failed: 0,
    loudness_measured_at: null,
    meta_source: null,
    cover_source: null,
    lyrics_source: null,
    lrc_path: null,
    imported_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
    ...overrides,
  };
}
