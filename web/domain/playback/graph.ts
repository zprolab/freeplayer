// Typed Web Audio graph: <audio> → EQ (10 peaking bands) → analyser → gain →
// destination. The graph is the volume authority once an element is routed
// through it (WebKit ignores the element's own volume after
// createMediaElementSource), so element.volume is forced to 1 on connect and
// every volume/gain change goes through the gain node.
//
// The structural interfaces below exist so tests can drive the graph without a
// real AudioContext; production passes the browser constructors.

import { EQ_BANDS, EQ_MAX, EQ_MIN } from './eq';

export interface AudioParamLike {
  value: number;
  cancelScheduledValues(time: number): void;
  setTargetAtTime(target: number, startTime: number, timeConstant: number): void;
}

export interface AudioNodeLike {
  connect(node: AudioNodeLike): void;
  disconnect(): void;
}

export interface AnalyserLike extends AudioNodeLike {
  fftSize: number;
  frequencyBinCount: number;
  smoothingTimeConstant: number;
  minDecibels: number;
  maxDecibels: number;
}

export interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}

export interface BiquadFilterLike extends AudioNodeLike {
  type: string;
  frequency: AudioParamLike;
  Q: AudioParamLike;
  gain: AudioParamLike;
}

/** The subset of AudioContext the graph needs (state includes the non-standard
 *  WebKit 'interrupted' state). */
export interface AudioContextLike {
  state: AudioContextState | 'interrupted';
  currentTime: number;
  destination: AudioNodeLike;
  createAnalyser(): AnalyserLike;
  createGain(): GainNodeLike;
  createBiquadFilter(): BiquadFilterLike;
  createMediaElementSource(element: HTMLAudioElement): AudioNodeLike;
  resume(): Promise<void> | void;
  close(): Promise<void> | void;
  addEventListener?(type: string, listener: () => void): void;
}

export type AudioContextFactory = () => AudioContextLike;

export const ANALYSIS_FFT_SIZE = 8192;
export const FFT_SIZES = [2048, 4096, 8192, 16384, 32768] as const;
export type FftSize = (typeof FFT_SIZES)[number];
export const EQ_Q = 1.4142;
const RESUME_RETRY_DELAY_MS = 250;
const DEFAULT_RESUME_RETRIES = 40;

export interface AudioGraphOptions {
  createContext?: AudioContextFactory;
  fftSize?: number;
  resumeRetries?: number;
  resumeRetryDelayMs?: number;
}

function defaultCreateContext(): AudioContextLike {
  const ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (ctor === undefined) throw new Error('Web Audio API unavailable in this environment');
  return new ctor();
}

export class AudioGraph {
  private readonly createContext: AudioContextFactory;
  private readonly resumeRetries: number;
  private readonly resumeRetryDelayMs: number;
  private ctx: AudioContextLike | null = null;
  private sourceNode: AudioNodeLike | null = null;
  private analyserNode: AnalyserLike | null = null;
  private gainNode: GainNodeLike | null = null;
  private eqFilters: BiquadFilterLike[] | null = null;
  private connectedElement: HTMLAudioElement | null = null;
  private readonly capturedElements = new WeakSet<HTMLAudioElement>();
  private burntElement: HTMLAudioElement | null = null;
  private pendingVolume = 1;
  private pendingMuted = false;
  private pendingGainDb = 0;
  private pendingEqGains: readonly number[] | null = null;
  private pendingEqEnabled = true;
  private resumeRetrying = false;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private fftSize: number;

  constructor(options: AudioGraphOptions = {}) {
    this.createContext = options.createContext ?? defaultCreateContext;
    this.resumeRetries = options.resumeRetries ?? DEFAULT_RESUME_RETRIES;
    this.resumeRetryDelayMs = options.resumeRetryDelayMs ?? RESUME_RETRY_DELAY_MS;
    this.fftSize = FFT_SIZES.includes((options.fftSize ?? ANALYSIS_FFT_SIZE) as FftSize)
      ? (options.fftSize ?? ANALYSIS_FFT_SIZE)
      : ANALYSIS_FFT_SIZE;
  }

  /** Internal nodes, read-only, for the UI adapter/tests that inspect the graph. */
  get context(): AudioContextLike | null {
    return this.ctx;
  }

  get gainNodeRef(): GainNodeLike | null {
    return this.gainNode;
  }

  get sourceNodeRef(): AudioNodeLike | null {
    return this.sourceNode;
  }

  get eqFilterNodes(): BiquadFilterLike[] | null {
    return this.eqFilters;
  }

  get connected(): HTMLAudioElement | null {
    return this.connectedElement;
  }

  get analyser(): AnalyserLike | null {
    return this.analyserNode;
  }

  get state(): AudioContextState | 'closed' | 'interrupted' {
    return this.ctx ? this.ctx.state : 'closed';
  }

  get contextTime(): number {
    return this.ctx && Number.isFinite(this.ctx.currentTime) ? this.ctx.currentTime : 0;
  }

  isConnectedTo(element: HTMLAudioElement | null): boolean {
    return (
      element !== null &&
      this.connectedElement === element &&
      this.analyserNode !== null &&
      this.ctx !== null &&
      this.ctx.state !== 'closed'
    );
  }

  isElementBurnt(element: HTMLAudioElement | null): boolean {
    return element !== null && this.burntElement === element;
  }

  setFftSize(size: number): number {
    const next = FFT_SIZES.includes(size as FftSize) ? size : ANALYSIS_FFT_SIZE;
    this.fftSize = next;
    if (this.analyserNode !== null) this.analyserNode.fftSize = next;
    return next;
  }

  getFftSize(): number {
    return this.analyserNode !== null ? this.analyserNode.fftSize : this.fftSize;
  }

  /** Route `element` through the graph. Idempotent for the live element; a
   *  previously captured element can never be routed again (WebKit throws), so
   *  it is reported as burnt and the current analyser is returned untouched. */
  connect(element: HTMLAudioElement): AnalyserLike | null {
    if (
      this.connectedElement === element &&
      this.analyserNode !== null &&
      this.ctx !== null &&
      this.ctx.state !== 'closed'
    ) {
      if (this.ctx.state !== 'running') this.resume();
      return this.analyserNode;
    }
    if (this.connectedElement !== element && this.capturedElements.has(element)) {
      this.burntElement = element;
      return this.analyserNode;
    }

    try {
      if (this.ctx === null || this.ctx.state === 'closed') {
        this.resetGraph();
        this.ctx = this.createContext();
        this.watchContextState();
      }
      if (this.analyserNode === null) {
        const analyser = this.ctx.createAnalyser();
        analyser.fftSize = this.fftSize;
        analyser.smoothingTimeConstant = 0.65;
        analyser.minDecibels = -90;
        analyser.maxDecibels = -10;
        this.analyserNode = analyser;
      }
      if (this.gainNode === null) {
        const gain = this.ctx.createGain();
        gain.gain.value = this.pendingVolume * Math.pow(10, this.pendingGainDb / 20);
        this.gainNode = gain;
      }
      if (this.eqFilters === null) {
        const ctx = this.ctx;
        this.eqFilters = EQ_BANDS.map((frequency) => {
          const filter = ctx.createBiquadFilter();
          filter.type = 'peaking';
          filter.frequency.value = frequency;
          filter.Q.value = EQ_Q;
          filter.gain.value = 0;
          return filter;
        });
        if (this.pendingEqGains !== null) this.applyTargets(ctx.currentTime);
      }

      if (this.connectedElement !== element) {
        if (this.sourceNode !== null) {
          try {
            this.sourceNode.disconnect();
          } catch {
            // already detached
          }
        }
        const source = this.ctx.createMediaElementSource(element);
        this.capturedElements.add(element);
        this.burntElement = null;
        // The graph owns volume/mute from here on.
        element.volume = 1;
        element.muted = false;
        source.connect(this.eqFilters[0] as BiquadFilterLike);
        for (let i = 1; i < this.eqFilters.length; i += 1) {
          this.eqFilters[i - 1]!.connect(this.eqFilters[i]!);
        }
        const lastFilter = this.eqFilters[this.eqFilters.length - 1]!;
        lastFilter.connect(this.analyserNode);
        this.analyserNode.connect(this.gainNode);
        this.gainNode.connect(this.ctx.destination);
        this.sourceNode = source;
        this.connectedElement = element;
      }
      this.resume();
      return this.analyserNode;
    } catch {
      this.resetGraph();
      return null;
    }
  }

  resume(): void {
    const ctx = this.ctx;
    if (ctx === null || ctx.state === 'closed' || ctx.state === 'running') return;
    if (this.resumeRetrying) return;
    this.resumeRetrying = true;
    let attempts = 0;
    const tryOnce = (): void => {
      this.resumeTimer = null;
      const current = this.ctx;
      if (current === null || current.state === 'closed' || current.state === 'running') {
        this.resumeRetrying = false;
        return;
      }
      // `resumeRetries` counts retries after the first attempt; 0 means
      // "try once, then give up and let the watchdog rebuild the pipeline".
      if (attempts > this.resumeRetries) {
        this.resumeRetrying = false;
        return;
      }
      attempts += 1;
      try {
        const pending = current.resume();
        if (pending === undefined || typeof pending.then !== 'function') {
          // No promise to await (older WebKit): poll the state on the retry
          // timer; the retry loop re-checks 'running' at its top.
          this.scheduleResumeRetry(tryOnce);
          return;
        }
        void pending
          .then(() => {
            if (this.state === 'running') this.resumeRetrying = false;
            else this.scheduleResumeRetry(tryOnce);
          })
          .catch(() => this.scheduleResumeRetry(tryOnce));
      } catch {
        this.scheduleResumeRetry(tryOnce);
      }
    };
    tryOnce();
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.pendingVolume = Math.min(Math.max(volume, 0), 1);
    this.applyGain(0.02);
  }

  /** Mute is a gain=0 state, never `element.muted`: the element is normalized. */
  setMuted(muted: boolean): void {
    this.pendingMuted = muted === true;
    this.applyGain(0.02);
  }

  setGainDb(gainDb: number): void {
    this.pendingGainDb = Number.isFinite(gainDb) ? gainDb : 0;
    this.applyGain(0.05);
  }

  applyEq(gains: readonly number[], enabled = true): void {
    this.pendingEqGains = gains;
    this.pendingEqEnabled = enabled;
    if (this.eqFilters === null || this.ctx === null || this.ctx.state === 'closed') return;
    this.applyTargets(this.ctx.currentTime);
  }

  dispose(): void {
    this.resetGraph();
    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.resumeRetrying = false;
    if (this.ctx !== null && this.ctx.state !== 'closed') {
      try {
        void this.ctx.close();
      } catch {
        // already closing
      }
    }
    this.ctx = null;
  }

  private applyGain(timeConstant: number): void {
    if (this.gainNode === null || this.ctx === null || this.ctx.state === 'closed') return;
    const target = (this.pendingMuted ? 0 : this.pendingVolume) * Math.pow(10, this.pendingGainDb / 20);
    const now = this.ctx.currentTime;
    this.gainNode.gain.cancelScheduledValues(now);
    this.gainNode.gain.setTargetAtTime(target, now, timeConstant);
  }

  private applyTargets(now: number): void {
    if (this.eqFilters === null || this.ctx === null || this.ctx.state === 'closed' || this.pendingEqGains === null) {
      return;
    }
    const gains = this.pendingEqEnabled ? this.pendingEqGains : this.pendingEqGains.map(() => 0);
    this.eqFilters.forEach((filter, index) => {
      const target = Math.min(Math.max(gains[index] ?? 0, EQ_MIN), EQ_MAX);
      filter.gain.cancelScheduledValues(now);
      filter.gain.setTargetAtTime(target, now, 0.05);
    });
  }

  private scheduleResumeRetry(next: () => void): void {
    this.resumeTimer = setTimeout(next, this.resumeRetryDelayMs);
  }

  private watchContextState(): void {
    const ctx = this.ctx;
    if (ctx === null || typeof ctx.addEventListener !== 'function') return;
    ctx.addEventListener('statechange', () => {
      if (this.ctx !== null && (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted')) {
        this.resume();
      }
    });
  }

  private resetGraph(): void {
    const nodes: Array<AudioNodeLike | null> = [this.sourceNode, this.analyserNode, this.gainNode];
    if (this.eqFilters !== null) nodes.push(...this.eqFilters);
    for (const node of nodes) {
      if (node !== null) {
        try {
          node.disconnect();
        } catch {
          // already detached
        }
      }
    }
    this.sourceNode = null;
    this.analyserNode = null;
    this.gainNode = null;
    this.eqFilters = null;
    this.connectedElement = null;
  }
}
