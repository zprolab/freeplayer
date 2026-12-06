// AudioEngine — the UI-facing audio graph handle.
//
// Backbone integration: the graph itself (context lifecycle, element capture,
// EQ → analyser → gain wiring, resume retries, pending volume/gain/EQ restore)
// lives in `domain/playback/graph.ts`. This class is the compatibility adapter
// the UI already imports: it keeps the legacy API (node fields, FFT/state
// subscriptions, document unlock listeners) while delegating all audio work to
// the typed backbone graph.

import { AudioGraph } from '@/domain/playback/graph';
import { ANALYSIS_FFT_SIZE, FFT_SIZES, type FftSize } from '@/domain/playback/graph';

type StateListener = (state: string) => void;

export class AudioEngine {
  // The underlying graph instance exists from construction (no AudioContext is
  // created until connect(), so this stays within the "no eager context" rule).
  // The playback engine receives this same graph, so the visualiser and the
  // transport observe one analyser/EQ chain instead of two parallel graphs.
  private readonly graphInstance: AudioGraph;
  private graph: AudioGraph | null = null;
  private pendingFftSize: number = ANALYSIS_FFT_SIZE;
  private readonly fftListeners = new Set<(size: number) => void>();
  private readonly stateListeners = new Set<StateListener>();
  private recoveryNeededFlag = false;
  private stateWatcherAttached = false;
  // Pending graph state applied when the graph is first built (launch path:
  // volume/gain/EQ are set before anything has played, so no context exists).
  private pendingVolume = 1;
  private pendingMuted = false;
  private pendingGainDb = 0;
  private pendingEqGains: number[] | null = null;
  private pendingEqEnabled = true;

  constructor() {
    this.graphInstance = new AudioGraph({
      fftSize: this.pendingFftSize,
      createContext: () => {
        const ctor = window.AudioContext ?? window.webkitAudioContext;
        if (ctor === undefined) throw new Error('Web Audio API unavailable in this environment');
        return new ctor();
      },
    });
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', this._unlock);
      document.addEventListener('keydown', this._unlock);
    }
  }

  private readonly _unlock = (): void => {
    this.resume();
  };

  private ensureGraph(): AudioGraph {
    if (this.graph === null) {
      this.graph = this.graphInstance;
      this.attachStateWatcher();
      if (this.pendingVolume !== 1) this.graph.setVolume(this.pendingVolume);
      if (this.pendingGainDb !== 0) this.graph.setGainDb(this.pendingGainDb);
      if (this.pendingEqGains !== null) this.graph.applyEq(this.pendingEqGains, this.pendingEqEnabled);
    }
    return this.graph;
  }

  private attachStateWatcher(): void {
    if (this.stateWatcherAttached) return;
    const ctx = this.graph?.context;
    if (!ctx || typeof ctx.addEventListener !== 'function') return;
    this.stateWatcherAttached = true;
    ctx.addEventListener('statechange', () => {
      const state = this.state;
      // WebKit leaves the context suspended/interrupted; the UI engine is what
      // nudges it back (the graph's own retry loop then does the waiting).
      if (state === 'suspended' || state === 'interrupted') this.resume();
      this._emitState(state);
    });
  }

  // ── graph surface (read-only for the UI) ────────────────────────────────
  /** The graph shared with the playback engine (analyser/EQ authority). */
  get graphRef(): AudioGraph {
    return this.graphInstance;
  }

  get ctx(): AudioContext | null {
    return (this.graph?.context ?? null) as AudioContext | null;
  }

  get analyser(): AnalyserNode | null {
    return (this.graph?.analyser ?? null) as AnalyserNode | null;
  }

  get gainNode(): GainNode | null {
    return (this.graph?.gainNodeRef ?? null) as GainNode | null;
  }

  get sourceNode(): MediaElementAudioSourceNode | null {
    return (this.graph?.sourceNodeRef ?? null) as MediaElementAudioSourceNode | null;
  }

  get eqFilters(): BiquadFilterNode[] | null {
    return (this.graph?.eqFilterNodes ?? null) as BiquadFilterNode[] | null;
  }

  get connectedElement(): HTMLAudioElement | null {
    return this.graph?.connected ?? null;
  }

  get state(): string {
    return this.graph?.state ?? 'closed';
  }

  get contextTime(): number {
    return this.graph?.contextTime ?? 0;
  }

  /** Compatibility flag: the graph owns retries; false once it is not closed. */
  get recoveryNeeded(): boolean {
    return this.recoveryNeededFlag;
  }

  isConnectedTo(element: HTMLAudioElement | null): boolean {
    return this.graph?.isConnectedTo(element) ?? false;
  }

  isElementBurnt(element: HTMLAudioElement | null): boolean {
    return this.graph?.isElementBurnt(element) ?? false;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────
  connect(audioElement: HTMLAudioElement | null): AnalyserNode | null {
    if (!audioElement) return null;
    const graph = this.ensureGraph();
    const analyser = graph.connect(audioElement);
    this.attachStateWatcher();
    const state = graph.state;
    // A cached connect on a suspended/interrupted context must ask the engine
    // to resume (the graph's connect already nudges it, but the UI adapter also
    // keeps its subscription/retry surface consistent).
    if (state !== 'running' && state !== 'closed') this.resume();
    return (analyser ?? null) as AnalyserNode | null;
  }

  resume(): void {
    this.graph?.resume();
  }

  dispose(): void {
    this.graph?.dispose();
    this.graph = null;
    this.recoveryNeededFlag = false;
    this.stateWatcherAttached = false;
  }

  // ── fft size preference ────────────────────────────────────────────────
  setFftSize(size: number): number {
    const next = FFT_SIZES.includes(size as FftSize) ? size : ANALYSIS_FFT_SIZE;
    this.pendingFftSize = next;
    const applied = this.graph ? this.graph.setFftSize(next) : next;
    this._emitFftSize(applied);
    return applied;
  }

  getFftSize(): number {
    return this.graph ? this.graph.getFftSize() : this.pendingFftSize;
  }

  subscribeFftSize(listener: (size: number) => void): () => void {
    this.fftListeners.add(listener);
    return () => {
      this.fftListeners.delete(listener);
    };
  }

  private _emitFftSize(size: number): void {
    for (const listener of this.fftListeners) {
      try {
        listener(size);
      } catch (err) {
        // no-report: listener notification is best-effort; a throwing subscriber
        // must not break the audio graph.
        console.error('fftSize listener failed:', err);
      }
    }
  }

  // ── gain / volume / EQ ─────────────────────────────────────────────────
  setGain(gainDb: number): void {
    this.pendingGainDb = Number.isFinite(gainDb) ? gainDb : 0;
    this.graph?.setGainDb(this.pendingGainDb);
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.pendingVolume = Math.min(Math.max(volume, 0), 1);
    this.graph?.setVolume(this.pendingVolume);
  }

  setMuted(muted: boolean): void {
    this.pendingMuted = muted === true;
    this.graph?.setMuted(this.pendingMuted);
  }

  applyEq(gains: number[], enabled = true): void {
    this.pendingEqGains = gains;
    this.pendingEqEnabled = enabled;
    this.graph?.applyEq(gains, enabled);
  }

  // ── state subscriptions ────────────────────────────────────────────────
  subscribeState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private _emitState(state: string): void {
    for (const listener of this.stateListeners) {
      try {
        listener(state);
      } catch (err) {
        // no-report: same best-effort subscriber contract as fftSize.
        console.error('Audio state listener failed:', err);
      }
    }
  }
}

/** Process-lifetime singleton (the audio device is a global resource). */
export const audioEngine = new AudioEngine();
