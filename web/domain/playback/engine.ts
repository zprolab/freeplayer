// Playback engine: owns the <audio> element, the Web Audio graph wiring, media
// events, play-session accounting and output honesty (watchdog + pipeline
// rebuild when WebKit keeps "playing" into a context that no longer renders).
//
// It is UI-agnostic: the controller decides WHAT to play, the engine reports
// WHAT HAPPENED through typed events. Ported from the legacy
// src/features/playback/{audio,engine}.js with the same behaviour, minus the
// React coupling.

import type { Track } from '@web/contract/models';

import { AudioGraph, type AnalyserLike } from './graph';
import { gainForTrack as loudnessGainForTrack, DEFAULT_TARGET_DB, type GainSource } from './loudness';

/** The subset of a track the engine needs to play and normalize it. */
export type AudioTrack = Pick<
  Track,
  'id' | 'title' | 'file_path' | 'duration' | 'loudness_lufs' | 'loudness_peak' | 'replaygain_gain'
>;

export interface PlaybackFailure {
  code:
    | 'PLAY_REJECTED'
    | 'MEDIA_ERR_ABORTED'
    | 'MEDIA_ERR_NETWORK'
    | 'MEDIA_ERR_DECODE'
    | 'MEDIA_ERR_SRC_NOT_SUPPORTED'
    | 'UNKNOWN';
  message: string;
  src: string;
  trackId: number | null;
  trackTitle: string | null;
}

export type PlaybackEvent =
  | { type: 'playing'; value: boolean }
  | { type: 'time'; position: number; duration: number }
  | { type: 'duration'; duration: number }
  | { type: 'ended' }
  | { type: 'failed'; failure: PlaybackFailure }
  | { type: 'outputLost'; reason: string }
  | { type: 'outputRecovered'; reason: string }
  | { type: 'element'; element: HTMLAudioElement };

export interface PlaySessionSnapshot {
  sessionId: number | null;
  durationSeconds: number;
  playPercentage: number;
}

/** The two session calls the engine needs from the bridge. */
export interface SessionBridge {
  playStart(trackId: number): Promise<number | boolean | null>;
  playEnd(snapshot: PlaySessionSnapshot): Promise<unknown>;
}

export interface NormalizationSettings {
  enabled: boolean;
  targetDb: number;
}

export interface PlaybackHealthOptions {
  intervalMs?: number;
  stalls?: number;
  cooldownMs?: number;
  maxRebuilds?: number;
  externalRecoveryDelayMs?: number;
}

export interface PlaybackEngineOptions {
  /** Element factory. A MediaElementAudioSourceNode exists once per element, so
   *  recovering from a dead graph means a new element as well. */
  createElement?: () => HTMLAudioElement;
  graph?: AudioGraph;
  bridge?: SessionBridge;
  now?: () => number;
  /** Override media URL construction (tests / alternative hosts). */
  mediaSrc?: (filePath: string) => string;
  health?: PlaybackHealthOptions;
}

export interface PlaybackHealthSettings extends Required<PlaybackHealthOptions> {}

const MEDIA_ERROR_CODES: Record<number, PlaybackFailure['code']> = {
  1: 'MEDIA_ERR_ABORTED',
  2: 'MEDIA_ERR_NETWORK',
  3: 'MEDIA_ERR_DECODE',
  4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
};

const DEFAULT_HEALTH: PlaybackHealthSettings = {
  intervalMs: 1000,
  stalls: 2,
  cooldownMs: 10_000,
  maxRebuilds: 6,
  externalRecoveryDelayMs: 1200,
};

/** WebKit builds use media://; Chromium hosts inject a loopback HTTP base. */
export function mediaBase(): string {
  const shell = typeof window === 'undefined' ? undefined : window.__FP_SHELL;
  return shell?.mediaBase !== undefined && shell.mediaBase !== '' ? shell.mediaBase : 'media://';
}

/** Percent-encode the whole path: encodeURI leaves '#' and '?' unescaped. */
export function mediaSrcFor(filePath: string, base = mediaBase()): string {
  return `${base}${encodeURIComponent(filePath)}`;
}

function defaultCreateElement(): HTMLAudioElement {
  if (typeof Audio !== 'undefined') return new Audio();
  if (typeof document !== 'undefined') return document.createElement('audio');
  throw new Error('no audio element factory available');
}

export class PlaybackEngine {
  private readonly createElement: () => HTMLAudioElement;
  private readonly graph: AudioGraph;
  private readonly bridge: SessionBridge | undefined;
  private readonly now: () => number;
  private readonly buildMediaSrc: (filePath: string) => string;
  private readonly healthSettings: PlaybackHealthSettings;
  private readonly listeners = new Set<(event: PlaybackEvent) => void>();

  audio: HTMLAudioElement;
  private boundElement: HTMLAudioElement | null = null;
  private handlers: Record<string, (event?: Event) => void> | null = null;

  private track: AudioTrack | null = null;
  private lastSecond = -1;
  private volume = 1;
  private muted = false;
  private normalization: NormalizationSettings = { enabled: false, targetDb: DEFAULT_TARGET_DB };

  private sessionId: number | null = null;
  private playedMs = 0;
  private segmentStart: number | null = null;
  private maxPosition = 0;
  private lastKnownPosition = 0;

  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuilding = false;
  private disposed = false;
  private stallCount = 0;
  private health = {
    lastElementTime: 0,
    lastContextTime: 0,
    rebuilds: 0,
    lastRebuildAt: 0,
    lostReported: false,
  };

  constructor(options: PlaybackEngineOptions = {}) {
    this.createElement = options.createElement ?? defaultCreateElement;
    this.graph = options.graph ?? new AudioGraph();
    this.bridge = options.bridge;
    this.now = options.now ?? (() => Date.now());
    this.buildMediaSrc = options.mediaSrc ?? ((filePath) => mediaSrcFor(filePath));
    this.healthSettings = { ...DEFAULT_HEALTH, ...(options.health ?? {}) };
    this.audio = this.createElement();
    this.attach(this.audio);
  }

  // ── events ──

  subscribe(listener: (event: PlaybackEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: PlaybackEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('[playback] listener failed', error);
      }
    }
  }

  // ── element wiring ──

  bind(): void {
    this.attach(this.audio);
  }

  unbind(): void {
    if (this.boundElement !== null) this.detach(this.boundElement);
  }

  private attach(audio: HTMLAudioElement): void {
    if (this.boundElement === audio) return;
    if (this.boundElement !== null) this.detach(this.boundElement);

    const handlers: Record<string, (event?: Event) => void> = {
      timeupdate: () => {
        const position = Number(audio.currentTime) || 0;
        this.notePosition(position);
        const whole = Math.floor(position);
        if (whole !== this.lastSecond) {
          this.lastSecond = whole;
          this.emit({ type: 'time', position, duration: this.duration });
        }
      },
      durationchange: () => this.emit({ type: 'duration', duration: Number(audio.duration) || 0 }),
      ended: () => {
        this.closeSegment();
        this.stopHealthMonitor();
        this.emit({ type: 'ended' });
      },
      play: () => {
        this.graph.connect(audio);
        this.graph.resume();
        if (this.segmentStart === null) this.segmentStart = this.now();
        this.startHealthMonitor();
        this.emit({ type: 'playing', value: true });
      },
      pause: () => {
        this.closeSegment();
        this.stopHealthMonitor();
        this.emit({ type: 'playing', value: false });
      },
      error: () => {
        this.stopHealthMonitor();
        const mediaError = audio.error;
        const code = mediaError !== null ? MEDIA_ERROR_CODES[mediaError.code] ?? 'UNKNOWN' : 'UNKNOWN';
        this.emit({
          type: 'failed',
          failure: {
            code,
            message: mediaError?.message ?? '',
            src: audio.src,
            trackId: this.track?.id ?? null,
            trackTitle: this.track?.title ?? null,
          },
        });
      },
    };
    audio.addEventListener('timeupdate', handlers['timeupdate']!);
    audio.addEventListener('durationchange', handlers['durationchange']!);
    audio.addEventListener('ended', handlers['ended']!);
    audio.addEventListener('play', handlers['play']!);
    audio.addEventListener('pause', handlers['pause']!);
    audio.addEventListener('error', handlers['error']!);
    this.handlers = handlers;
    this.boundElement = audio;
    // Element is never the authority: input volume/mute live in the graph.
    audio.volume = 1;
    audio.muted = false;
    if (!audio.paused) this.startHealthMonitor();
  }

  private detach(audio: HTMLAudioElement): void {
    if (this.handlers === null || this.boundElement !== audio) return;
    for (const name of ['timeupdate', 'durationchange', 'ended', 'play', 'pause', 'error']) {
      const handler = this.handlers[name];
      if (handler !== undefined) audio.removeEventListener(name, handler);
    }
    this.handlers = null;
    this.boundElement = null;
  }

  // ── playback ──

  /** Play `track`. Rejects if the element refuses to start (the caller decides
   *  how fatal that is); a session is only opened after playback started. */
  async play(track: AudioTrack): Promise<true> {
    const id = track.id ?? null;
    // A repeat of the same track still ends the previous session first.
    if (this.sessionId !== null) {
      try {
        await this.closeSession();
      } catch (error) {
        console.error('[playback] failed to close session', error);
      }
    }
    this.track = track;
    this.lastSecond = -1;
    this.maxPosition = 0;
    this.lastKnownPosition = 0;
    this.stallCount = 0;
    this.health.rebuilds = 0;
    this.health.lostReported = false;

    const audio = this.audio;
    audio.src = this.buildMediaSrc(track.file_path);
    this.graph.setGainDb(this.gainForTrack(track).gainDb);
    this.graph.connect(audio);
    this.graph.resume();
    await audio.play();
    await this.openSession(id ?? track.id);
    return true;
  }

  pause(): void {
    this.audio.pause();
  }

  resume(): void {
    this.graph.resume();
    void this.audio.play().catch((error: unknown) => {
      this.emit({
        type: 'failed',
        failure: {
          code: 'PLAY_REJECTED',
          message: error instanceof Error ? error.message : String(error),
          src: this.audio.src,
          trackId: this.track?.id ?? null,
          trackTitle: this.track?.title ?? null,
        },
      });
    });
  }

  seek(time: number): void {
    const position = Math.max(0, Number(time) || 0);
    this.audio.currentTime = position;
    this.notePosition(position);
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    this.volume = Math.min(Math.max(volume, 0), 1);
    // The graph is the only executor: element.volume is normalized to 1 on
    // adoption/connect so a re-created element cannot double-apply the level.
    this.graph.setVolume(this.volume);
  }

  setMuted(muted: boolean): void {
    this.muted = muted === true;
    // Mute is a gain=0 state; element.muted is never used.
    this.graph.setMuted(this.muted);
  }

  setNormalization(settings: Partial<NormalizationSettings>): void {
    this.normalization = {
      enabled: settings.enabled === true,
      targetDb: Number.isFinite(settings.targetDb) ? (settings.targetDb as number) : DEFAULT_TARGET_DB,
    };
  }

  get normalizationSettings(): NormalizationSettings {
    return { ...this.normalization };
  }

  gainForTrack(track: AudioTrack): { gainDb: number; source: GainSource } {
    return loudnessGainForTrack(track, this.normalization);
  }

  refreshGain(track?: AudioTrack): void {
    const row = track ?? this.track;
    if (row === null) return;
    this.graph.setGainDb(this.gainForTrack(row).gainDb);
  }

  applyEq(gains: readonly number[], enabled = true): void {
    this.graph.applyEq(gains, enabled);
  }

  // ── getters ──

  get paused(): boolean {
    return this.audio.paused;
  }

  get currentTime(): number {
    return Number(this.audio.currentTime) || 0;
  }

  get duration(): number {
    const value = Number(this.audio.duration);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  get analyser(): AnalyserLike | null {
    return this.graph.analyser;
  }

  get trackId(): number | null {
    return this.track?.id ?? null;
  }

  get currentTrack(): AudioTrack | null {
    return this.track;
  }

  get currentVolume(): number {
    return this.volume;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  // ── sessions & accounting ──

  private notePosition(position: number): void {
    if (position > this.maxPosition) this.maxPosition = position;
    this.lastKnownPosition = position;
  }

  private closeSegment(): void {
    if (this.segmentStart === null) return;
    this.playedMs += this.now() - this.segmentStart;
    this.segmentStart = null;
    this.notePosition(this.currentTime || this.lastKnownPosition);
  }

  sessionSnapshot(): PlaySessionSnapshot {
    const startedAt = this.segmentStart;
    const playedMs = this.playedMs + (startedAt !== null ? this.now() - startedAt : 0);
    const duration = this.duration;
    const percentage = duration > 0 ? Math.min((this.maxPosition / duration) * 100, 100) : 0;
    return {
      sessionId: this.sessionId,
      durationSeconds: Math.round(playedMs / 1000),
      playPercentage: Math.round(percentage),
    };
  }

  private async openSession(trackId: number): Promise<number | null> {
    if (this.bridge === undefined) return null;
    this.closeSegment();
    this.playedMs = 0;
    this.segmentStart = this.now();
    const id = await this.bridge.playStart(trackId);
    this.sessionId = typeof id === 'number' && Number.isFinite(id) ? id : null;
    return this.sessionId;
  }

  async closeSession(): Promise<PlaySessionSnapshot | null> {
    const snapshot = this.sessionSnapshot();
    this.sessionId = null;
    this.playedMs = 0;
    this.segmentStart = null;
    this.maxPosition = 0;
    this.lastKnownPosition = 0;
    if (snapshot.sessionId === null || this.bridge === undefined) return null;
    await this.bridge.playEnd(snapshot);
    return snapshot;
  }

  resetSession(): void {
    this.closeSegment();
    this.sessionId = null;
    this.playedMs = 0;
    this.segmentStart = null;
    this.maxPosition = 0;
    this.lastKnownPosition = 0;
  }

  async closeSessionOnUnmount(): Promise<PlaySessionSnapshot | null> {
    this.closeSegment();
    if (this.sessionId === null) return null;
    const snapshot = this.sessionSnapshot();
    this.sessionId = null;
    this.playedMs = 0;
    this.segmentStart = null;
    if (this.bridge === undefined) return snapshot;
    await this.bridge.playEnd(snapshot);
    return snapshot;
  }

  // ── output watchdog / pipeline recovery ──
  //
  // WebKit reports playback from the media pipeline, not the output device:
  // after another app takes the output, the element keeps advancing while the
  // routed AudioContext silently stops rendering. Compare both clocks.

  requestRecovery(reason = 'external', options: { force?: boolean } = {}): void {
    if (this.disposed) return;
    this.graph.resume();
    this.stallCount = 0;
    this.health.lostReported = false;
    if (!options.force && this.graph.state === 'running' && this.graph.isConnectedTo(this.audio)) return;
    this.scheduleRecovery(reason, this.healthSettings.externalRecoveryDelayMs, options.force === true);
  }

  private startHealthMonitor(): void {
    if (this.healthTimer !== null || this.disposed || typeof setInterval !== 'function') return;
    this.health.lastElementTime = this.currentTime;
    this.health.lastContextTime = this.graph.contextTime;
    this.stallCount = 0;
    this.healthTimer = setInterval(() => this.healthTick(), this.healthSettings.intervalMs);
  }

  private stopHealthMonitor(): void {
    if (this.healthTimer !== null) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private healthTick(): void {
    if (this.disposed || this.rebuilding) return;
    const audio = this.audio;
    if (audio.paused) {
      this.stopHealthMonitor();
      return;
    }
    if (!this.graph.isConnectedTo(audio)) {
      // Direct element output is audible without a context; only an element
      // WebKit has captured but no longer renders needs a rebuild.
      if (this.graph.isElementBurnt(audio)) this.requestInternalRecovery('burnt-element');
      return;
    }
    const state = this.graph.state;
    const elementTime = this.currentTime;
    const contextTime = this.graph.contextTime;
    const elementAdvanced = elementTime - this.health.lastElementTime > 0.25;
    const contextAdvanced = contextTime - this.health.lastContextTime > 0.1;
    this.health.lastElementTime = elementTime;
    this.health.lastContextTime = contextTime;

    if (state === 'running' && contextAdvanced) {
      this.stallCount = 0;
      this.health.rebuilds = 0;
      this.health.lostReported = false;
      return;
    }
    if (state === 'running' && !elementAdvanced) return; // buffering/seeking

    this.stallCount += 1;
    if (this.stallCount < this.healthSettings.stalls) return;
    this.stallCount = 0;
    this.requestInternalRecovery(state === 'running' ? 'stalled-context' : `context-${state}`);
  }

  private requestInternalRecovery(reason: string): void {
    this.graph.resume();
    if (this.rebuilding) return;
    if (this.health.rebuilds >= this.healthSettings.maxRebuilds) {
      if (!this.health.lostReported) {
        this.health.lostReported = true;
        this.emit({ type: 'outputLost', reason });
      }
      return;
    }
    const timestamp = this.now();
    if (timestamp - this.health.lastRebuildAt < this.healthSettings.cooldownMs) return;
    this.health.lastRebuildAt = timestamp;
    this.health.rebuilds += 1;
    this.scheduleRecovery(reason, 0, true);
  }

  private scheduleRecovery(reason: string, delayMs: number, force: boolean): void {
    if (this.disposed || this.rebuilding || this.recoveryTimer !== null) return;
    const run = (): void => {
      this.recoveryTimer = null;
      if (this.disposed || this.rebuilding) return;
      const audio = this.audio;
      if (audio.paused) return;
      if (!force && this.graph.state === 'running' && this.graph.isConnectedTo(audio)) return;
      void this.rebuildPipeline(reason);
    };
    if (delayMs > 0) this.recoveryTimer = setTimeout(run, delayMs);
    else run();
  }

  /** Replace element + graph, restoring source, position and play state. The
   *  old element can never be routed again, so this is the only recovery. */
  private async rebuildPipeline(reason: string): Promise<boolean> {
    if (this.disposed || this.rebuilding) return false;
    const old = this.audio;
    const wasPlaying = !old.paused;
    const position = this.currentTime;
    const src = old.src;
    this.rebuilding = true;
    try {
      this.detach(old);
      try {
        old.pause();
      } catch {
        // ignore
      }
      this.graph.dispose();
      if (src === '') return false;

      const next = this.createElement();
      this.audio = next;
      this.attach(next);
      next.src = src;
      // Re-apply the output state to the fresh element through the graph; the
      // element itself stays normalized (P1-8: rebuilt element used to bring
      // back stale volume/mute).
      this.graph.setVolume(this.volume);
      this.graph.setMuted(this.muted);
      if (position > 0) {
        try {
          next.currentTime = position;
        } catch {
          // element may not be seekable yet
        }
      }
      this.graph.connect(next);
      if (!this.graph.isConnectedTo(next)) {
        this.emit({ type: 'outputLost', reason });
        return false;
      }
      this.emit({ type: 'element', element: next });
      if (wasPlaying) {
        try {
          await next.play();
        } catch (error) {
          this.emit({
            type: 'failed',
            failure: {
              code: 'PLAY_REJECTED',
              message: error instanceof Error ? error.message : String(error),
              src,
              trackId: this.track?.id ?? null,
              trackTitle: this.track?.title ?? null,
            },
          });
        }
      }
      this.emit({ type: 'outputRecovered', reason });
      return true;
    } catch {
      this.emit({ type: 'outputLost', reason });
      return false;
    } finally {
      this.rebuilding = false;
      this.health.lastElementTime = this.currentTime;
      this.health.lastContextTime = this.graph.contextTime;
      this.stallCount = 0;
      if (!this.disposed) this.startHealthMonitor();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopHealthMonitor();
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.unbind();
    this.graph.dispose();
    this.listeners.clear();
  }
}
