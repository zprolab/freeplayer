// AudioEngine — manages Web Audio API graph lifecycle
// Single instance per app; survives React remount

import { EQ_BANDS } from '@/features/playback/eqPresets.js';

// FFT size for the analyser. 2048 gives a 21.5 Hz bin at 44.1 kHz, which puts
// the whole 20-40 Hz range (the leftmost 10% of the log-frequency axis) inside
// a single bin — the bass end of the spectrogram then renders as flat blocks.
// 8192 (5.4 Hz/bin) gives ~4x the low-band resolution; the cost is a 186 ms
// analysis window instead of 46 ms, which only shows up as transient smearing.
// Users can change this at runtime (setFftSize) — see the visualizer quality
// selector. A per-band split (long window for bass, short for transients) was
// evaluated and rejected: the two bands' window centres land ~325 ms apart at
// 32768/4096, so the spectrogram shows bass late enough to read as a replay
// rather than a visualisation.
const ANALYSIS_FFT_SIZE = 8192;
const FFT_SIZES = [2048, 4096, 8192, 16384, 32768];

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.gainNode = null;
    this.sourceNode = null;
    this.eqFilters = null;
    this.connectedElement = null;
    this._pendingGainDb = 0;
    this._pendingVolume = 1;
    this._resumeRetrying = false;
    this._fftSize = ANALYSIS_FFT_SIZE;
    this._fftListeners = new Set();
    // WKWebView/Safari freeze the AudioContext without a user gesture;
    // any interaction unlocks it so late-mounted visualizers get data.
    this._unlock = () => this.resume();
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', this._unlock);
      document.addEventListener('keydown', this._unlock);
    }
  }

  // Disconnect and drop every node. Nodes built on a closed AudioContext are
  // dead and throw on connect(), so a context rebuild must never reuse them.
  _resetGraph() {
    if (this.sourceNode) {
      try { this.sourceNode.disconnect(); } catch {}
    }
    if (this.analyser) {
      try { this.analyser.disconnect(); } catch {}
    }
    if (this.gainNode) {
      try { this.gainNode.disconnect(); } catch {}
    }
    if (this.eqFilters) {
      this.eqFilters.forEach((f) => { try { f.disconnect(); } catch {} });
    }
    this.sourceNode = null;
    this.analyser = null;
    this.gainNode = null;
    this.eqFilters = null;
    this.connectedElement = null;
  }

  // Change the analysis resolution at runtime. The analyser is part of the
  // pass-through chain, so reassigning fftSize is audible-safe and takes
  // effect on the next getByteFrequencyData(); the caller resets its
  // spectrogram history because the bin count changes underneath it.
  setFftSize(size) {
    const next = FFT_SIZES.includes(size) ? size : ANALYSIS_FFT_SIZE;
    const changed = next !== this._fftSize;
    this._fftSize = next;
    if (this.analyser && this.analyser.fftSize !== next) {
      this.analyser.fftSize = next;
      this._emitFftSize(next);
    } else if (changed && !this.analyser) {
      // No analyser yet (nothing has played): the value is pending, and
      // subscribers still need to see the choice for their own UI state.
      this._emitFftSize(next);
    }
    return next;
  }

  getFftSize() {
    return this.analyser ? this.analyser.fftSize : this._fftSize;
  }

  // Both the Settings page and the visualizer control show this value; whoever
  // changes it must be reflected on the other surface.
  subscribeFftSize(listener) {
    this._fftListeners.add(listener);
    return () => this._fftListeners.delete(listener);
  }

  _emitFftSize(size) {
    for (const listener of this._fftListeners) {
      try {
        listener(size);
      } catch (err) {
        console.error('fftSize listener failed:', err);
      }
    }
  }

  connect(audioElement) {
    if (!audioElement) return null;
    if (this.ctx && this.ctx.state !== 'closed'
      && this.connectedElement === audioElement && this.analyser) {
      return this.analyser;
    }

    try {
      if (!this.ctx || this.ctx.state === 'closed') {
        // Dead context: every node built on it is dead too. Reset the whole
        // graph — a stale sourceNode would also make the next
        // createMediaElementSource on the same element throw InvalidStateError.
        this._resetGraph();
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (!this.analyser) {
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = this._fftSize;
        this.analyser.smoothingTimeConstant = 0.65;
        this.analyser.minDecibels = -90;
        this.analyser.maxDecibels = -10;
      }
      if (!this.gainNode) {
        this.gainNode = this.ctx.createGain();
        // User volume AND replaygain are both applied here: once the
        // element is routed through the graph (WebKit ignores the
        // element's own volume/mute in that case), this node is the
        // single volume authority, so it must start at exactly the
        // effective volume the user had before the graph connected.
        this.gainNode.gain.value = this._pendingVolume * Math.pow(10, this._pendingGainDb / 20);
      }
      if (!this.eqFilters) {
        this.eqFilters = EQ_BANDS.map((freq) => {
          const f = this.ctx.createBiquadFilter();
          f.type = 'peaking';
          f.frequency.value = freq;
          f.Q.value = 1.4142;
          return f;
        });
        // Restore a curve that was applied before the graph existed
        // (startup or AudioContext rebuild) — mirrors setGain's pending pattern.
        if (this._pendingEqGains) this._applyTargets(this.ctx.currentTime);
      }
      if (this.connectedElement !== audioElement) {
        // Detach the previous element's source first: keeping it wired would
        // leave the old element feeding the analyser alongside the new one.
        if (this.sourceNode) {
          try { this.sourceNode.disconnect(); } catch {}
        }
        this.sourceNode = this.ctx.createMediaElementSource(audioElement);
        // From here on the element output flows through this graph, where
        // its own volume/mute attributes no longer apply (WKWebView).
        // Normalize it so the graph gain node is the only volume control
        // and volume can never be double-applied.
        audioElement.volume = 1;
        this.sourceNode.connect(this.eqFilters[0]);
        for (let i = 1; i < this.eqFilters.length; i++) {
          this.eqFilters[i - 1].connect(this.eqFilters[i]);
        }
        // Analyser sits AFTER the EQ chain so the visualizer shows the
        // spectrum the user actually hears, EQ included.
        this.eqFilters[this.eqFilters.length - 1].connect(this.analyser);
        this.analyser.connect(this.gainNode);
        this.gainNode.connect(this.ctx.destination);
        this.connectedElement = audioElement;
      }
      // Late graph wiring (e.g. visualizer mounted after playback started)
      // must not leave the context suspended — that freezes the analyser
      // AND silences the element routed through it.
      this.resume();
      return this.analyser;
    } catch (err) {
      console.warn('Audio graph wiring failed:', err.message);
      // A dangling sourceNode makes the next createMediaElementSource on the
      // same element throw InvalidStateError — reset the whole graph so a
      // retry starts from a clean slate.
      this._resetGraph();
      return null;
    }
  }

  resume() {
    if (!this.ctx || this.ctx.state === 'closed' || this.ctx.state === 'running') return;
    // One in-flight retry chain at a time — concurrent resume() calls must
    // not each spawn their own loop.
    if (this._resumeRetrying) return;
    this._resumeRetrying = true;
    const MAX_RETRIES = 20;
    let attempts = 0;
    const scheduleRetry = () => setTimeout(tryOnce, 250);
    const tryOnce = () => {
      if (!this.ctx || this.ctx.state === 'closed' || this.ctx.state === 'running') {
        this._resumeRetrying = false;
        return;
      }
      if (attempts >= MAX_RETRIES) {
        // Give up quietly — the next interaction triggers a fresh resume().
        this._resumeRetrying = false;
        return;
      }
      attempts++;
      try {
        this.ctx.resume().then(() => {
          if (this.ctx && this.ctx.state === 'suspended') {
            scheduleRetry();
          } else {
            this._resumeRetrying = false;
          }
        }).catch(() => scheduleRetry());
      } catch {
        scheduleRetry();
      }
    };
    tryOnce();
  }

  setGain(gainDb) {
    this._pendingGainDb = gainDb;
    // A closed context throws on currentTime/gain access — record the pending
    // value and stay quiet until the graph is rebuilt.
    if (!this.gainNode || !this.ctx || this.ctx.state === 'closed') return;
    const targetGain = this._pendingVolume * Math.pow(10, gainDb / 20);
    const now = this.ctx.currentTime;
    this.gainNode.gain.cancelScheduledValues(now);
    this.gainNode.gain.setTargetAtTime(targetGain, now, 0.05);
  }

  // User volume. While the element is routed through the graph this is the
  // only effective volume control (the element's own volume is ignored by
  // WebKit once a MediaElementSource exists), so it is applied here in
  // addition to the element fallback used before the graph connects.
  setVolume(volume) {
    // NaN/Infinity would poison the gain value and the pending restore.
    if (!Number.isFinite(volume)) return;
    this._pendingVolume = Math.min(Math.max(volume, 0), 1);
    if (!this.gainNode || !this.ctx || this.ctx.state === 'closed') return;
    const targetGain = this._pendingVolume * Math.pow(10, this._pendingGainDb / 20);
    const now = this.ctx.currentTime;
    this.gainNode.gain.cancelScheduledValues(now);
    this.gainNode.gain.setTargetAtTime(targetGain, now, 0.02);
  }

  applyEq(gains, enabled = true) {
    this._pendingEqGains = gains;
    this._pendingEqEnabled = enabled;
    if (!this.eqFilters || !this.ctx || this.ctx.state === 'closed') return;
    this._applyTargets(this.ctx.currentTime);
  }

  _applyTargets(now) {
    if (!this.eqFilters || !this.ctx || this.ctx.state === 'closed' || !this._pendingEqGains) return;
    const targets = this._pendingEqEnabled ? this._pendingEqGains : this._pendingEqGains.map(() => 0);
    this.eqFilters.forEach((f, i) => {
      const t = Math.min(Math.max(targets[i] ?? 0, -12), 12);
      f.gain.cancelScheduledValues(now);
      f.gain.setTargetAtTime(t, now, 0.05);
    });
  }

  // Tear the graph down. The app keeps one AudioContext for its whole
  // lifetime, so production code never calls this today — it exists for tests
  // and for a future teardown path. Idempotent and safe to call repeatedly:
  // later setGain/setVolume/applyEq calls record pending values and no-op until
  // connect() rebuilds the graph. The document unlock listeners are
  // process-lifetime (registered once in the constructor) and are deliberately
  // NOT removed here: a dispose/connect cycle must keep the "any interaction
  // resumes the AudioContext" behaviour.
  dispose() {
    this._resetGraph();
    this._resumeRetrying = false;
    if (this.ctx && this.ctx.state !== 'closed') {
      try { this.ctx.close(); } catch {}
    }
    this.ctx = null;
  }
}

// Singleton — one audio graph for the app lifetime
export const audioEngine = new AudioEngine();
