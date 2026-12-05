// PlaybackEngine — the playback stream, kept free of React.
//
// Owns everything that is true regardless of who is rendering:
//   - the <audio> element and its source (`media://<encoded path>`)
//   - the Web Audio graph wiring (EQ → analyser → gain)
//   - the media event surface (play/pause/timeupdate/durationchange/error/ended)
//   - play sessions and listening accounting (playStart/playEnd)
//
// It knows nothing about queues, play modes or React state: the UI layer decides
// WHAT to play and calls play(track); the engine reports what happened through
// subscribe(). That boundary is what makes the backend replaceable — swapping
// Web Audio for a native CoreAudio engine should only mean reimplementing this
// class, not touching components. (The queue-navigation decision stays in
// playQueue.js as pure functions for the same reason.)
//
// Audio accounting uses played-position, not wall-clock:
//   playedMs    — only accumulates while the element is actually playing, so a
//                 pause/background/sleep no longer counts as listening time
//   maxPosition — highest position reached, so a skip reports a low percentage
//                 and seeking back does not lower it

import { audioEngine } from '@/features/playback/audio';
import { DEFAULT_TARGET_DB, gainForTrack } from '@/features/playback/loudness';

const MEDIA_ERROR_CODES = {
  1: 'MEDIA_ERR_ABORTED',
  2: 'MEDIA_ERR_NETWORK',
  3: 'MEDIA_ERR_DECODE',
  4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
};

// Where a track's bytes come from.
//
// WebKit builds use the `media://` custom scheme (WKURLSchemeHandler streams
// the file with Range support). Chromium-based hosts cannot play custom
// schemes reliably, so they inject `window.__FP_SHELL.mediaBase` pointing at a
// same-origin loopback HTTP base instead — that is also what keeps
// createMediaElementSource + Web Audio working without CORS tricks. The
// injected shell config is written at document start, before this module runs.
export function mediaBase() {
  const shell = typeof window !== 'undefined' ? window.__FP_SHELL : null;
  return (shell && typeof shell.mediaBase === 'string' && shell.mediaBase) || 'media://';
}

// The encoded path is appended after the base, so both forms carry the whole
// path percent-encoded: encodeURI leaves '#' and '?' unescaped, which the
// browser reads as fragment/query and truncates.
export function mediaSrcFor(filePath: string): string {
  return `${mediaBase()}${encodeURIComponent(filePath)}`;
}

// The element factory. A MediaElementAudioSourceNode may exist only once per
// element, so recovering from a dead AudioContext (the audio device was taken
// away by another app, the context was interrupted past its last chance) means
// replacing the element as well: the old one can never be routed again.
function createAudioElement() {
  if (typeof Audio !== 'undefined') return new Audio();
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    return document.createElement('audio');
  }
  return null;
}

// How often the output watchdog samples the element/context clocks while audio
// is playing, how many consecutive bad samples mean "not rendering", how long a
// rebuild must not repeat, and how many rebuilds one playback stretch is worth.
const HEALTH_INTERVAL_MS = 1000;
const HEALTH_STALLS = 2;
const REBUILD_COOLDOWN_MS = 10_000;
const MAX_REBUILDS = 6;

interface HealthState {
  lastElementTime: number;
  lastContextTime: number;
  stalls: number;
  rebuilds: number;
  lastRebuildAt: number;
  lostReported: boolean;
}

export interface NormalizationSettings {
  enabled: boolean;
  targetDb: number;
}

export class PlaybackEngine {
  _createElement: () => HTMLAudioElement | null;
  audio: HTMLAudioElement | null;
  bridge: any;
  _listeners: Set<(type: string, payload: any) => void>;
  _bound: boolean;
  _boundElement: HTMLAudioElement | null;
  _lastSecond: number;
  _sessionId: any;
  _playedMs: number;
  _segmentStart: number | null;
  _maxPosition: number;
  _lastKnownPosition: number;
  _trackId: any;
  _trackTitle: string | null;
  _track: any;
  _normalization: NormalizationSettings;
  _volume: number;
  _healthTimer: any;
  _recoveryTimer: any;
  _rebuilding: boolean;
  _disposed: boolean;
  _health: HealthState;
  _handlers: any;
  _mediaStateEvents: string[] | null;

  constructor({ audio, bridge, createElement }: { audio?: HTMLAudioElement; bridge?: any; createElement?: () => HTMLAudioElement | null } = {}) {
    this._createElement = typeof createElement === 'function' ? createElement : createAudioElement;
    this.audio = audio || this._createElement();
    this.bridge = bridge || (typeof window !== 'undefined' ? window.freeplayer : null);
    this._listeners = new Set();
    this._bound = false;
    this._boundElement = null;
    this._lastSecond = -1;
    this._mediaStateEvents = null;

    // Session + accounting state
    this._sessionId = null;
    this._playedMs = 0;
    this._segmentStart = null;   // wall clock when the current play segment began
    this._maxPosition = 0;
    this._lastKnownPosition = 0;
    this._trackId = null;
    // Kept alongside the id so an error report can name the track that failed
    // (the UI shows it in the playback error notice).
    this._trackTitle = null;
    // The full row, so a settings change can re-apply this track's gain
    // without waiting for the next play.
    this._track = null;

    // Dynamic volume: the playback half of features/playback/useDynamicVolume.
    // The UI writes this through setNormalization(); every play computes the
    // gain from the row's stored measurement and the configured target.
    this._normalization = { enabled: false, targetDb: DEFAULT_TARGET_DB };
    // User volume, retained because a pipeline rebuild has to restore it on the
    // replacement element before the graph takes over as the volume authority.
    this._volume = 1;

    // Output watchdog + pipeline recovery (see _healthTick/_rebuildPipeline).
    this._healthTimer = null;
    this._recoveryTimer = null;
    this._rebuilding = false;
    this._disposed = false;
    this._health = {
      lastElementTime: 0,
      lastContextTime: 0,
      stalls: 0,
      rebuilds: 0,
      lastRebuildAt: 0,
      lostReported: false,
    };
  }

  // ── events ──

  subscribe(listener: (type: string, payload: any) => void): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(type: string, payload: any): void {
    for (const listener of this._listeners) {
      try {
        listener(type, payload);
      } catch (err) {
        console.error('PlaybackEngine listener failed:', err);
      }
    }
  }

  // ── element wiring ──

  // Idempotent: binds the element's media events once. Safe to call after a
  // remount — the engine outlives the UI layer. The same routine re-attaches
  // after a pipeline rebuild swaps in a replacement element.
  bind(): void {
    if (!this.audio || this._boundElement === this.audio) return;
    this._attach(this.audio);
  }

  unbind(): void {
    if (this._boundElement) this._detach(this._boundElement);
  }

  _attach(audio: HTMLAudioElement): void {
    if (!audio || this._boundElement === audio) return;
    if (this._boundElement) this._detach(this._boundElement);

    this._handlers = {
      timeupdate: () => {
        const t = audio.currentTime || 0;
        this._notePosition(t);
        const whole = Math.floor(t);
        if (whole !== this._lastSecond) {
          this._lastSecond = whole;
          this._emit('timeupdate', t);
        }
      },
      durationchange: () => this._emit('durationchange', audio.duration || 0),
      ended: () => {
        this._closeSegment();
        this._stopHealthMonitor();
        this._emit('ended', null);
      },
      play: () => {
        // The graph must exist on every play path, including ones that bypass
        // the UI (repeat-one, media keys, other windows).
        audioEngine.connect(audio);
        audioEngine.resume();
        if (this._segmentStart == null) this._segmentStart = Date.now();
        this._startHealthMonitor();
        this._emit('playing', true);
      },
      pause: () => {
        this._closeSegment();
        this._stopHealthMonitor();
        this._emit('playing', false);
      },
      error: () => {
        this._stopHealthMonitor();
        const err = audio.error;
        this._emit('error', {
          code: err?.code,
          name: MEDIA_ERROR_CODES[(err?.code ?? 0) as keyof typeof MEDIA_ERROR_CODES] || 'UNKNOWN',
          message: err?.message || '',
          src: audio.src,
          trackId: this._trackId,
          trackTitle: this._trackTitle,
        });
      },
    };

    audio.addEventListener('timeupdate', this._handlers.timeupdate);
    audio.addEventListener('durationchange', this._handlers.durationchange);
    audio.addEventListener('ended', this._handlers.ended);
    audio.addEventListener('play', this._handlers.play);
    audio.addEventListener('pause', this._handlers.pause);
    audio.addEventListener('error', this._handlers.error);
    this._mediaStateEvents = ['loadedmetadata', 'canplay', 'playing', 'stalled', 'waiting', 'abort', 'emptied', 'suspend'];
    this._handlers.mediaState = (event: Event) => this._emit('mediastate', {
      type: event.type,
      src: audio.src,
      readyState: audio.readyState,
      networkState: audio.networkState,
      currentTime: audio.currentTime,
      duration: audio.duration,
    });
    for (const name of this._mediaStateEvents) audio.addEventListener(name, this._handlers.mediaState);
    this._boundElement = audio;
    this._bound = true;

    // A bind() that happens after playback already started (a remount while
    // audio is running) must still put the watchdog to work.
    if (!audio.paused) this._startHealthMonitor();
  }

  _detach(audio: HTMLAudioElement): void {
    if (!audio || !this._handlers || this._boundElement !== audio) return;
    for (const name of ['timeupdate', 'durationchange', 'ended', 'play', 'pause', 'error']) {
      audio.removeEventListener(name, this._handlers[name]);
    }
    if (this._mediaStateEvents) {
      for (const name of this._mediaStateEvents) {
        audio.removeEventListener(name, this._handlers.mediaState);
      }
    }
    this._boundElement = null;
    this._bound = false;
  }

  // ── output watchdog ──
  //
  // WebKit reports playback from the media pipeline, not from the audio output
  // device: after another app grabs the output (or the device changes), the
  // element keeps advancing while the routed AudioContext silently stops
  // rendering. Nothing in the API says "you are inaudible", so the watchdog
  // compares the two clocks: the element's position must advance together with
  // the context's clock. A context that is not 'running' counts as stalled
  // immediately (resume() is already retrying it).

  _startHealthMonitor(): void {
    if (this._healthTimer != null || this._disposed) return;
    if (typeof setInterval !== 'function') return;
    this._health.lastElementTime = Number(this.audio?.currentTime) || 0;
    this._health.lastContextTime = audioEngine.contextTime || 0;
    this._health.stalls = 0;
    this._healthTimer = setInterval(() => this._healthTick(), HEALTH_INTERVAL_MS);
  }

  _stopHealthMonitor(): void {
    if (this._healthTimer != null) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
  }

  _healthTick(): void {
    if (this._disposed || this._rebuilding) return;
    const audio = this.audio;
    if (!audio) {
      this._stopHealthMonitor();
      return;
    }
    if (audio.paused) {
      this._stopHealthMonitor();
      return;
    }

    if (!audioEngine.isConnectedTo(audio)) {
      // Direct element output (the graph never took over) is audible without a
      // context, so there is no clock to compare. Only an element WebKit has
      // permanently captured but no longer renders needs a rebuild.
      if (audioEngine.isElementBurnt(audio)) this._requestRecovery('burnt-element');
      return;
    }

    const state = audioEngine.state;
    const elementTime = Number(audio.currentTime) || 0;
    const contextTime = Number(audioEngine.contextTime) || 0;
    const elementAdvanced = elementTime - this._health.lastElementTime > 0.25;
    const contextAdvanced = contextTime - this._health.lastContextTime > 0.1;
    this._health.lastElementTime = elementTime;
    this._health.lastContextTime = contextTime;

    if (state === 'running' && contextAdvanced) {
      // Audible path is healthy: the rebuild budget is per-problem, not
      // per-session, so a later interruption still gets its own retries.
      this._health.stalls = 0;
      this._health.rebuilds = 0;
      this._health.lostReported = false;
      return;
    }
    // No element progress means buffering/seeking, not an output failure.
    if (state === 'running' && !elementAdvanced) return;

    this._health.stalls += 1;
    if (this._health.stalls < HEALTH_STALLS) return;
    this._health.stalls = 0;
    this._requestRecovery(state === 'running' ? 'stalled-context' : `context-${state}`);
  }

  // Public: the native shells call this after an audio-session interruption,
  // wake-from-sleep or output-route change (window.__freeplayerAudioRecovery).
  //
  // A resume usually suffices, so the rebuild is delayed and skipped when the
  // context came back. `force` is for an event that changed the OUTPUT DEVICE
  // itself (macOS default-output change, iOS route change): the context can
  // still report 'running' while its audio unit points at a device that no
  // longer exists — the exact silent-but-"playing" state — so the graph is
  // rebuilt on the new device instead of trusting the state flag.
  requestRecovery(reason = 'external', { force = false }: { force?: boolean } = {}): void {
    if (this._disposed || !this.audio) return;
    audioEngine.resume();
    this._health.stalls = 0;
    this._health.lostReported = false;
    if (!force && audioEngine.state === 'running' && audioEngine.isConnectedTo(this.audio)) return;
    this._scheduleRecovery(reason, 1200, force);
  }

  _requestRecovery(reason: string): void {
    audioEngine.resume();
    if (this._rebuilding) return;
    if (this._health.rebuilds >= MAX_REBUILDS) {
      if (!this._health.lostReported) {
        this._health.lostReported = true;
        this._emit('outputLost', { reason });
      }
      return;
    }
    const now = Date.now();
    if (now - this._health.lastRebuildAt < REBUILD_COOLDOWN_MS) return;
    this._health.lastRebuildAt = now;
    this._health.rebuilds += 1;
    // The watchdog already proved the context is not rendering (its clock is
    // frozen even though it reports 'running'), so this rebuild must not be
    // skipped by the "state says running" re-check used for external requests.
    this._scheduleRecovery(reason, 0, true);
  }

  _scheduleRecovery(reason: string, delay: number, force = false): void {
    if (this._disposed || this._rebuilding) return;
    if (this._recoveryTimer != null) return;
    const run = () => {
      this._recoveryTimer = null;
      if (this._disposed || this._rebuilding) return;
      const audio = this.audio;
      if (!audio || audio.paused) return;
      if (!force && audioEngine.state === 'running' && audioEngine.isConnectedTo(audio)) return;
      this._rebuildPipeline(reason);
    };
    if (delay > 0 && typeof setTimeout === 'function') {
      this._recoveryTimer = setTimeout(run, delay);
    } else {
      run();
    }
  }

  // Replace element + AudioContext, keeping source, position and play state.
  //
  // Everything in the old context is dead, and the old element can never be
  // routed again (createMediaElementSource is once per element), so this is the
  // only recovery path — and it is deliberately observable: the adapter swaps
  // its audioRef on 'audioelement', and 'outputRecovered'/'outputLost' reach the
  // diagnostics log.
  async _rebuildPipeline(reason: string): Promise<boolean> {
    if (this._disposed || this._rebuilding) return false;
    const old = this.audio;
    if (!old) return false;

    const wasPlaying = !old.paused;
    const position = Number(old.currentTime) || 0;
    const src = old.src;
    this._rebuilding = true;
    try {
      // Detach BEFORE pausing: the pause handler would close the listening
      // segment and split one play into two history rows.
      this._detach(old);
      try { old.pause(); } catch {}
      audioEngine.dispose();
      if (!src) return false;

      const next = this._createElement();
      if (!next) return false;
      this.audio = next;
      this._attach(next);
      next.src = src;
      next.volume = this._volume;
      if (position > 0) {
        try { next.currentTime = position; } catch {}
      }

      audioEngine.connect(next);
      if (!audioEngine.isConnectedTo(next)) {
        this._emit('outputLost', { reason });
        return false;
      }
      // The adapter points its audioRef (and the visualiser's prop) at the new
      // element; without this the UI keeps observing a dead one.
      this._emit('audioelement', next);

      if (wasPlaying) {
        try {
          await next.play();
        } catch (err: any) {
          this._emit('error', {
            name: 'PLAY_REJECTED',
            message: String(err?.message || err),
            src,
            trackId: this._trackId,
            trackTitle: this._trackTitle,
          });
        }
      }
      this._emit('outputRecovered', { reason });
      return true;
    } catch (err: any) {
      console.warn('Audio pipeline rebuild failed:', err);
      this._emit('outputLost', { reason });
      return false;
    } finally {
      this._rebuilding = false;
      this._health.lastElementTime = Number(this.audio?.currentTime) || 0;
      this._health.lastContextTime = audioEngine.contextTime || 0;
      this._health.stalls = 0;
      if (!this._disposed) this._startHealthMonitor();
    }
  }

  // ── playback ──

  // Point the element at a track and start it. Resolves once playback started
  // and the session exists; rejects with the underlying play() error otherwise
  // (the caller decides whether that is fatal — a session is never opened for a
  // track that failed to start).
  async play(track: any): Promise<any> {
    if (!this.audio || !track) return false;

    const id = track.id ?? null;
    // A repeat of the SAME track still ends the previous session first: one
    // looping track used to be reported as a single session that grew forever
    // (an hour of looping = one play_history row), because the old repeat path
    // only rewound the element.
    if (this._sessionId != null) {
      try {
        await this.closeSession();
      } catch (err) {
        console.error('Failed to end play session:', err);
      }
    }
    this._trackId = id;
    this._trackTitle = track.title ?? null;
    this._track = track;
    this._lastSecond = -1;
    this._mediaStateEvents = null;
    this._maxPosition = 0;
    this._lastKnownPosition = 0;
    this._health.stalls = 0;
    this._health.rebuilds = 0;
    this._health.lostReported = false;

    // Re-read the element AFTER the session await: an output recovery can swap
    // the element while the previous session closes, and the old one is no
    // longer able to make sound.
    const audio = this.audio;
    if (!audio) return false;

    audio.src = mediaSrcFor(track.file_path);
    audioEngine.setGain(this.gainForTrack(track));
    // Wire the graph before play(): the EQ must be in the playback path in every
    // view, and re-routing a playing element mid-flight audibly hiccups.
    audioEngine.connect(audio);
    audioEngine.resume();

    await audio.play();
    await this.openSession(id);
    return true;
  }

  pause(): void {
    this.audio?.pause();
  }

  resume(): void {
    if (!this.audio) return;
    audioEngine.resume();
    this.audio.play().catch((err) => this._emit('error', {
      name: 'PLAY_REJECTED',
      message: String(err?.message || err),
      trackId: this._trackId,
      trackTitle: this._trackTitle,
    }));
  }

  seek(time: number): void {
    if (!this.audio) return;
    const t = Math.max(0, Number(time) || 0);
    this.audio.currentTime = t;
    this._notePosition(t);
  }

  setVolume(v: number): void {
    if (Number.isFinite(v)) this._volume = Math.min(Math.max(v, 0), 1);
    if (this.audio) this.audio.volume = v;
    audioEngine.setVolume(v);
  }

  setReplayGain(db: number): void {
    audioEngine.setGain(db || 0);
  }

  // ── dynamic volume ──

  /**
   * Update the normalization settings. Does not touch the audio graph on its
   * own: `refreshGain` applies the new settings to whatever is loaded, and the
   * caller has the freshest track row (the engine's copy is from play time and
   * may predate a measurement that just landed).
   */
  setNormalization({ enabled = false, targetDb = DEFAULT_TARGET_DB }: Partial<NormalizationSettings> = {}): void {
    this._normalization = {
      enabled: !!enabled,
      targetDb: Number.isFinite(Number(targetDb)) ? Number(targetDb) : DEFAULT_TARGET_DB,
    };
  }

  /** The gain this track should play at under the current settings. */
  gainForTrack(track: any): any {
    return gainForTrack(track, this._normalization).gainDb;
  }

  /**
   * Re-apply the current track's gain. Called when the target changes, when the
   * feature is toggled, and when a measurement lands for the playing track.
   * Passing the row explicitly keeps a just-measured track from being missed;
   * the engine's stored copy is only a fallback for callers without one.
   */
  refreshGain(track: any): void {
    const row = track || this._track;
    if (!row) return;
    audioEngine.setGain(this.gainForTrack(row));
  }

  get paused() {
    return this.audio ? this.audio.paused : true;
  }

  get currentTime() {
    return this.audio?.currentTime || 0;
  }

  get duration() {
    return this.audio?.duration || 0;
  }

  // ── sessions & accounting ──

  _notePosition(t: number): void {
    if (t > this._maxPosition) this._maxPosition = t;
    this._lastKnownPosition = t;
  }

  // Fold the elapsed wall clock of the current play segment into playedMs.
  // Called on every transition that stops playback.
  _closeSegment(): void {
    if (this._segmentStart == null) return;
    this._playedMs += Date.now() - this._segmentStart;
    this._segmentStart = null;
    this._notePosition(this.audio?.currentTime || this._lastKnownPosition);
  }

  async openSession(trackId: any): Promise<any> {
    if (!this.bridge?.playStart) return null;
    this._closeSegment();
    this._playedMs = 0;
    this._segmentStart = Date.now();
    const id = await this.bridge.playStart(trackId);
    this._sessionId = id ?? null;
    return this._sessionId;
  }

  // What the session should be recorded as, derived from played position rather
  // than wall clock. Returns null when there is nothing to close.
  sessionSnapshot(): any {
    const startedAt = this._segmentStart;
    const playedMs = this._playedMs + (startedAt != null ? Date.now() - startedAt : 0);
    const duration = this.duration;
    const percentage = duration > 0 ? Math.min((this._maxPosition / duration) * 100, 100) : 0;
    return {
      sessionId: this._sessionId,
      durationSeconds: Math.round(playedMs / 1000),
      playPercentage: Math.round(percentage),
    };
  }

  // Ends the open session (if any) and clears the accounting state.
  async closeSession(): Promise<any> {
    const snapshot = this.sessionSnapshot();
    this._sessionId = null;
    this._playedMs = 0;
    this._segmentStart = null;
    this._maxPosition = 0;
    this._lastKnownPosition = 0;
    if (!snapshot.sessionId || !this.bridge?.playEnd) return null;
    await this.bridge.playEnd(snapshot);
    return snapshot;
  }

  // Drop session + accounting state WITHOUT reporting it. Used when switching to
  // a different track: the previous session is closed by closeSession() first.
  resetSession(): void {
    this._closeSegment();
    this._sessionId = null;
    this._playedMs = 0;
    this._segmentStart = null;
    this._maxPosition = 0;
    this._lastKnownPosition = 0;
  }

  get trackId() {
    return this._trackId;
  }

  setTrackId(id: any): void {
    this._trackId = id;
  }

  dispose(): void {
    this._disposed = true;
    this._stopHealthMonitor();
    if (this._recoveryTimer != null) {
      clearTimeout(this._recoveryTimer);
      this._recoveryTimer = null;
    }
    this.unbind();
    audioEngine.dispose();
  }

  // Called when the UI layer unmounts. Reports the open session so an ended
  // session is never lost, but leaves the engine (and the audio graph) intact:
  // it is a process-lifetime singleton and a remount must not lose playback.
  async closeSessionOnUnmount(): Promise<any> {
    this._closeSegment();
    if (this._sessionId == null) return null;
    const snapshot = this.sessionSnapshot();
    this._sessionId = null;
    this._playedMs = 0;
    this._segmentStart = null;
    if (!this.bridge?.playEnd) return snapshot;
    await this.bridge.playEnd(snapshot);
    return snapshot;
  }
}

// The app runs one engine for the lifetime of the process; the UI layer may
// unmount and remount around it (StrictMode, HMR, window switches) without
// losing the audio element or an in-flight session.
let shared: PlaybackEngine | null = null;

export function getPlaybackEngine(): PlaybackEngine {
  if (!shared) shared = new PlaybackEngine();
  return shared;
}

export function __setPlaybackEngineForTests(engine: PlaybackEngine): void {
  shared = engine;
}
