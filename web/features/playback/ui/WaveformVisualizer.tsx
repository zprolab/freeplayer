import { useRef, useEffect, useCallback } from 'react';
import { audioEngine } from '@/features/playback/audio';
import { monoFontStack } from '@/utils/fonts';
import { pushSpectrogramFrame } from '@/utils/spectrogram';
import { waveformWindow, WAVEFORM_WINDOW_SAMPLES } from '@/utils/waveform';
import { useVisualizerQuality } from '@/features/preferences/useVisualizerQuality';

// ── Constants ──
const WAVEFORM_COLOR = '#e24329';
const WAVEFORM_GLOW = 'rgba(197, 54, 31, 0.22)';
const BG_COLOR = '#1a1a1e';
const GRID_COLOR = 'rgba(13, 122, 65, 0.14)';
const GRID_MAJOR = 'rgba(13, 122, 65, 0.28)';
const LABEL_COLOR = 'rgba(255, 255, 255, 0.45)';
const LABEL_DIM = 'rgba(255, 255, 255, 0.25)';

const LAYOUT = {
  waveformTop: 0.08,
  waveformHeight: 0.47,
  dividerH: 0.02,
  spectrumHeight: 0.38,
};

const MIN_SPECTROGRAM_ROWS = 100;
const MAX_SPECTROGRAM_ROWS = 800;

// ── Log-frequency axis ──
// FFT bins are linear in frequency, so a linear axis squeezes everything above
// a few kHz into the last few percent of the width (a 2048-point FFT at 44.1k
// puts 20 kHz at bin 928/1024 — 91% of the plot, but musically almost empty).
// Both the spectrogram and the spectrum bars are therefore drawn on a log axis
// spanning F_MIN..F_MAX, which is also the only way the fixed 20/100/500/2k/8k/
// 20k labels can be honestly placed.
const F_MIN = 20;
const F_MAX = 20000;
const LOG_SPAN = Math.log(F_MAX / F_MIN);

// Frequency shown at a normalised position (0..1 → 20 Hz..20 kHz) and its
// inverse. Shared by the axis mapping and the label placement so the two can
// never disagree.
function freqAtLogFrac(frac: number): number {
  return F_MIN * Math.exp(LOG_SPAN * Math.min(Math.max(frac, 0), 1));
}

function logFracOfFreq(freq: number): number {
  return Math.log(Math.max(freq, F_MIN) / F_MIN) / LOG_SPAN;
}

// Per-column FFT bin index for a plot of `plotW` pixels. Cached because the
// spectrogram inner loop runs once per pixel per frame — calling Math.log there
// would cost ~1M calls/frame.
//
// A MAP, not a single slot. The two callers use different geometries — the
// spectrogram maps `dplotW` columns, the spectrum maps `barCount` bars — so a
// one-entry cache would be evicted by whichever ran last and rebuild a
// 1300-entry Int32Array (plus its Math.log calls) on every frame. It happens to
// hold today only because each mode calls one of them per frame; alternating
// callers would thrash it.
const LOG_BIN_CACHE_MAX = 6;
const logBinMaps = new Map<string, Int32Array>();
function getLogBinMap(plotW: number, binCount: number, sampleRate: number): Int32Array {
  const key = `${plotW}:${binCount}:${sampleRate}`;
  const hit = logBinMaps.get(key);
  if (hit) return hit;
  const map = new Int32Array(plotW);
  for (let px = 0; px < plotW; px++) {
    map[px] = binIndexAt(px, plotW, binCount, sampleRate);
  }
  // Bound the cache: geometries change on resize, and this must not grow with
  // every window size the user drags through.
  if (logBinMaps.size >= LOG_BIN_CACHE_MAX) {
    logBinMaps.delete(logBinMaps.keys().next().value!);
  }
  logBinMaps.set(key, map);
  return map;
}

function binIndexAt(px: number, plotW: number, binCount: number, sampleRate: number): number {
  const nyquist = sampleRate / 2;
  const freq = freqAtLogFrac(px / Math.max(plotW - 1, 1));
  return Math.min(binCount - 1, Math.max(0, Math.round((freq / nyquist) * binCount)));
}

// ── Spectrogram color gradient (thermal camera style) ──
function spectrogramColor(t: number): [number, number, number] {
  if (t <= 0) return [15, 15, 20];
  if (t < 0.2) {
    const s = t / 0.2;
    return [Math.round(15 + 30 * s), Math.round(15 + 30 * s), Math.round(20 + 160 * s)];
  }
  if (t < 0.4) {
    const s = (t - 0.2) / 0.2;
    return [Math.round(45 + 30 * s), Math.round(45 + 150 * s), Math.round(180 + 40 * s)];
  }
  if (t < 0.55) {
    const s = (t - 0.4) / 0.15;
    return [Math.round(75 + 80 * s), Math.round(195 + 40 * s), Math.round(220 - 100 * s)];
  }
  if (t < 0.7) {
    const s = (t - 0.55) / 0.15;
    return [Math.round(155 + 100 * s), Math.round(235 - 30 * s), Math.round(120 - 90 * s)];
  }
  if (t < 0.85) {
    const s = (t - 0.7) / 0.15;
    return [Math.round(255), Math.round(205 - 90 * s), Math.round(30)];
  }
  return [255, Math.round(115 - 30 * ((t - 0.85) / 0.15)), 0];
}

// Precomputed 256-entry color LUT (r,g,b,a per entry). The spectrogram inner
// loop runs once per pixel per frame (~800k pixels at full width) — indexing
// the LUT avoids a function call plus a per-pixel array allocation.
const SPECTRO_LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = spectrogramColor(i / 255);
    const o = i * 4;
    lut[o] = r;
    lut[o + 1] = g;
    lut[o + 2] = b;
    lut[o + 3] = 255;
  }
  return lut;
})();

// Per-frame scratch buffers.
//
// These were module-level, i.e. SHARED BY EVERY INSTANCE. That works only
// because exactly one visualizer is mounted today: a second one would overwrite
// the first's spectrogram history, its ImageData and its envelope buffers, and
// the symptom would be two scopes showing each other's frames with nothing in
// the logs. They are per-instance now, created once per mount and threaded
// through the draw calls, so a second instance is simply independent.
//
// Still reused across frames rather than reallocated — that was the point of
// hoisting them in the first place.
interface WaveformScratch {
  spectrogram: Uint8Array[] | null;      // ring of Uint8Array rows, survives remounts in-instance
  imageData: ImageData | null;           // spectrogram ImageData
  row: Uint8ClampedArray;                // one decoded row, blitted per screen row
  freq: Uint8Array<ArrayBuffer> | null;  // getByteFrequencyData target
  time: Uint8Array<ArrayBuffer> | null;  // getByteTimeDomainData target
  waveMin: Float32Array | null;          // waveform envelope, per column
  waveMax: Float32Array | null;
  bars: Float64Array | null;             // spectrum bar levels
}

function createScratch(): WaveformScratch {
  return {
    spectrogram: null,       // ring of Uint8Array rows, survives remounts in-instance
    imageData: null,         // spectrogram ImageData
    row: new Uint8ClampedArray(0),  // one decoded row, blitted per screen row
    freq: null,              // getByteFrequencyData target
    time: null,              // getByteTimeDomainData target
    waveMin: null,           // waveform envelope, per column
    waveMax: null,
    bars: null,              // spectrum bar levels
  };
}

// ═══════════════════════════════════════════════════════════════
//  Component
// ═══════════════════════════════════════════════════════════════

export interface WaveformVisualizerProps {
  audioElement: HTMLAudioElement | null;
  trackId?: number | null;
  mode: string;
  onModeChange: (mode: string) => void;
}

export default function WaveformVisualizer({ audioElement, trackId, mode, onModeChange }: WaveformVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const animFrameRef = useRef<number | null>(null);
  // Per-instance scratch, created once and reused across frames — see
  // createScratch() for why this is not module-level state.
  //
  // Created inside an effect rather than during render: `if (!ref.current)
  // ref.current = ...` is the usual lazy-init pattern but it reads a ref while
  // rendering (react-hooks/refs), and useState would forbid mutating the buffers
  // it holds (react-hooks/immutability). A ref filled from effects is the shape
  // this actually is: a stable mutable box that nothing renders from directly.
  const scratchRef = useRef<WaveformScratch | null>(null);
  // Shared with the Settings page: the engine owns the live fftSize and both
  // surfaces subscribe, so changing it in one place updates the other.
  const { quality: qualitySize, changeQuality, tiers: qualityTiers } = useVisualizerQuality();
  const quality = qualitySize;

  // Reset spectrogram history when the track changes, and again when the
  // analysis resolution changes: the history rows are allocated per bin count,
  // so rows filled at the previous fftSize would render at the wrong width.
  useEffect(() => {
    const scratch = (scratchRef.current ??= createScratch());
    scratch.spectrogram = null;
  }, [trackId, quality]);

  // Resume suspended context on play
  useEffect(() => {
    if (!audioElement) return;
    const resume = () => {
      audioEngine.resume();
      audioEngine.connect(audioElement);
    };
    audioElement.addEventListener('play', resume);
    return () => audioElement.removeEventListener('play', resume);
  }, [audioElement]);

  // Canvas sizing — cap the backing scale: the visualizer is a live display,
  // 1.5x keeps it sharp while halving canvas + ImageData memory vs 2x Retina.
  // P2: cached CSS size so the draw loop never forces a layout read per frame.
  const sizeRef = useRef({ w: 0, h: 0 });
  const sizeCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    // Compare against the values the DOM will actually store. canvas.width is an
    // integer while rect.width * dpr is not, so comparing the raw float was
    // always true: every call reset the canvas and re-applied the scale, even
    // when nothing had changed.
    const nextW = Math.round(rect.width * dpr);
    const nextH = Math.round(rect.height * dpr);
    // The canvas element is re-created when the visualizer is switched off and
    // back on (the off branch renders no <canvas>), while this callback, the
    // cached size and ctxRef all outlive it. A cached context can therefore
    // belong to an unmounted canvas; assigning width/height resets the
    // transform, so the new context is fetched and re-scaled even when the pixel
    // size happens to be unchanged.
    const ctxStale = !ctxRef.current || ctxRef.current.canvas !== canvas;
    if (ctxStale || canvas.width !== nextW || canvas.height !== nextH) {
      canvas.width = nextW;
      canvas.height = nextH;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.scale(dpr, dpr);
      ctxRef.current = ctx;
    }
    sizeRef.current = { w: rect.width, h: rect.height };
  }, []);

  useEffect(() => {
    sizeCanvas();
    window.addEventListener('resize', sizeCanvas);
    return () => window.removeEventListener('resize', sizeCanvas);
  }, [sizeCanvas]);

  // ── Draw loop ──
  useEffect(() => {
    if (mode === 'off') return;

    const canvas = canvasRef.current;
    if (!canvas) return;

    let running = true;
    const scratch = (scratchRef.current ??= createScratch());

    const schedule = () => {
      if (!running) return;
      // P2: when paused, drop to ~4fps — 60fps no-signal painting is wasted work
      if (audioElement && audioElement.paused) {
        // window.setTimeout keeps the ref a plain numeric id (the DOM's
        // signature), matching requestAnimationFrame and cancelAnimationFrame.
        animFrameRef.current = window.setTimeout(draw, 250);
      } else {
        animFrameRef.current = requestAnimationFrame(draw);
      }
    };

    const draw = () => {
      if (!running || mode === 'off') return;
      // Layout reads only when the size is unknown (resize listener keeps it
      // fresh) — or when the mounted canvas is not the one ctxRef was created
      // from. Turning the visualizer off unmounts <canvas> and turning it back
      // on mounts a fresh element, but the size effect above depends only on
      // [sizeCanvas] and does not re-run. The stale non-zero size kept the old
      // guard from firing and frames went into the detached canvas, leaving the
      // panel blank until a window resize (P1-6).
      if (sizeRef.current.w === 0 || ctxRef.current?.canvas !== canvas) sizeCanvas();
      const ctx = ctxRef.current;
      const W = sizeRef.current.w;
      const H = sizeRef.current.h;

      const an = audioElement ? audioEngine.connect(audioElement) : null;

      if (!ctx || !an || !W || !H) {
        if (ctx && W && H) drawNoSignal(ctx, W, H);
        schedule();
        return;
      }

      const bufferLen = an.frequencyBinCount;
      // getByteTimeDomainData needs an fftSize-long array (the FFT input
      // window), not frequencyBinCount (its half): handing it a shorter buffer
      // silently drops the tail of every analysis window. The waveform draws
      // only the newest WAVEFORM_WINDOW_SAMPLES of it (utils/waveform.js), so
      // the quality tier changes the spectrum without reshaping the trace.
      let freq = scratch.freq;
      let time = scratch.time;
      if (!freq || freq.length !== bufferLen || !time || time.length !== an.fftSize) {
        freq = new Uint8Array(bufferLen);
        time = new Uint8Array(an.fftSize);
        scratch.freq = freq;
        scratch.time = time;
      }
      an.getByteFrequencyData(freq);
      an.getByteTimeDomainData(time);

      const sampleRate = audioEngine.ctx?.sampleRate || 44100;
      if (mode === 'spectrogram') {
        drawSpectrogramMode(ctx, freq, bufferLen, W, H, sampleRate, scratch);
      } else {
        drawWaveformMode(ctx, freq, time, bufferLen, W, H, sampleRate, scratch);
      }

      schedule();
    };

    draw();

    return () => {
      running = false;
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        clearTimeout(animFrameRef.current);
        animFrameRef.current = null;
      }
    };
  }, [audioElement, trackId, mode, sizeCanvas]);

  if (mode === 'off') {
    return (
      <div className="visualizer visualizer--off">
        <div className="visualizer-off-inner">
          <span className="visualizer-off-label mono">VISUALIZER OFF</span>
          <button className="visualizer-off-btn" onClick={() => onModeChange('waveform')} title="Press V to enable">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <polyline points="4 12 10 18 20 6"/>
            </svg>
            Enable
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="visualizer">
      <canvas ref={canvasRef} className="visualizer-canvas" />

      {/* Mode + analysis quality. Quality trades frequency against time
          resolution; the two are inversely proportional for any window, so it
          is a preference the listener has to pick, not a value with a
          "correct" setting. */}
      <div className="visualizer-controls">
        <div className="vis-quality" role="group" aria-label="Analysis quality">
          <span className="vis-quality-label mono">FFT</span>
          {qualityTiers.map((tier) => (
            <button
              key={tier.id}
              type="button"
              className={`vis-quality-btn ${quality === tier.fftSize ? 'vis-quality-btn--active' : ''}`}
              aria-pressed={quality === tier.fftSize}
              onClick={() => changeQuality(tier.id)}
              title={`${tier.label} — ${tier.hint} (${tier.detail})`}
            >
              {tier.label}
            </button>
          ))}
        </div>

        <div className="vis-mode-group">
          <button
            className={`vis-mode-btn ${mode === 'waveform' ? 'vis-mode-btn--active' : ''}`}
            onClick={() => onModeChange('waveform')}
            title="Oscilloscope + Spectrum (V to toggle, Shift+V to cycle)"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <polyline points="1,8 4,3 7,10 10,6 13,13 15,9"/>
            </svg>
          </button>
          <button
            className={`vis-mode-btn ${mode === 'spectrogram' ? 'vis-mode-btn--active' : ''}`}
            onClick={() => onModeChange('spectrogram')}
            title="Spectrogram Waterfall"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
              <rect x="1" y="1" width="3" height="14" rx="0.5" opacity="0.3"/>
              <rect x="5" y="3" width="3" height="12" rx="0.5" opacity="0.5"/>
              <rect x="9" y="5" width="3" height="10" rx="0.5" opacity="0.7"/>
              <rect x="13" y="2" width="2" height="13" rx="0.5" opacity="0.9"/>
            </svg>
          </button>
        </div>
        <button
          className="vis-mode-btn vis-mode-btn--off"
          onClick={() => onModeChange('off')}
          title="Turn Off Visualizer"
        >
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <line x1="4" y1="4" x2="12" y2="12"/>
            <line x1="12" y1="4" x2="4" y2="12"/>
          </svg>
        </button>
      </div>

    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
//  Mode: Waveform + Spectrum bars
// ═══════════════════════════════════════════════════════════════

function drawWaveformMode(ctx: CanvasRenderingContext2D, freqData: Uint8Array, timeData: Uint8Array, _bufferLen: number, W: number, H: number, sampleRate: number, scratch: WaveformScratch): void {
  // Solid background — prevents transparent-canvas bleed-through
  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, W, H);

  const wfTop = Math.round(H * LAYOUT.waveformTop);
  const wfH = Math.round(H * LAYOUT.waveformHeight);
  const divH = Math.round(H * LAYOUT.dividerH);
  const spTop = wfTop + wfH + divH;
  const spH = Math.round(H * LAYOUT.spectrumHeight);
  const spBaseline = spTop + spH;

  drawGrid(ctx, W, H, wfTop, wfH, spTop, spH, spBaseline);
  drawWaveform(ctx, timeData, W, wfTop, wfH, scratch);

  // Check if any frequency data is above noise floor (P2: no spread — the
  // 1024-element spread allocates an argument array every frame)
  let maxFreq = 0;
  for (let i = 0; i < freqData.length; i++) {
    const value = freqData[i]!;
    if (value > maxFreq) maxFreq = value;
  }
  // Noise floor for the spectrum panel. Kept low because a larger FFT spreads
  // the same energy over more bins, so the low bands sit close to 0 even with
  // music playing — a high threshold would blank the panel's left third.
  if (maxFreq > 2) {
    drawSpectrum(ctx, freqData, W, spTop, spH, sampleRate, scratch);
  }

  drawLabels(ctx, W, H, wfTop, wfH, spBaseline);

  // Subtle peak indicator bar — confirms data is flowing
  const peakW = Math.min((maxFreq / 255) * (W - 20), W - 20);
  ctx.fillStyle = `rgba(197, 54, 31, ${0.15 + (maxFreq / 255) * 0.4})`;
  ctx.fillRect(10, H - 3, peakW, 1.5);
}

// ═══════════════════════════════════════════════════════════════
//  Mode: Spectrogram (waterfall heatmap)
// ═══════════════════════════════════════════════════════════════

function drawSpectrogramMode(ctx: CanvasRenderingContext2D, freqData: Uint8Array, bufferLen: number, W: number, H: number, sampleRate: number, scratch: WaveformScratch): void {
  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, W, H);

  const marginTop = 18;
  const marginBottom = 42;
  const marginLeft = 12;
  const marginRight = 12;
  const plotW = W - marginLeft - marginRight;
  const plotH = H - marginTop - marginBottom;

  // Dynamic row count: 1 row per pixel of plot height (capped)
  const numRows = Math.max(MIN_SPECTROGRAM_ROWS, Math.min(MAX_SPECTROGRAM_ROWS, Math.floor(plotH)));

  // Initialize or resize spectrogram buffer
  let spectrogram = scratch.spectrogram;
  if (!spectrogram) {
    spectrogram = new Array<Uint8Array>(numRows);
    for (let i = 0; i < numRows; i++) {
      spectrogram[i] = new Uint8Array(bufferLen);
    }
  } else if (spectrogram.length !== numRows) {
    const oldLen = spectrogram.length;
    const newBuffer = new Array<Uint8Array>(numRows);
    if (numRows > oldLen) {
      const diff = numRows - oldLen;
      for (let i = 0; i < diff; i++) {
        newBuffer[i] = new Uint8Array(bufferLen);
      }
      for (let i = 0; i < oldLen; i++) {
        newBuffer[diff + i] = spectrogram[i]!;
      }
    } else {
      const diff = oldLen - numRows;
      for (let i = 0; i < numRows; i++) {
        newBuffer[i] = spectrogram[diff + i]!;
      }
    }
    spectrogram = newBuffer;
  }

  // Shift history up, append new frequency data at the end (byte copies —
  // see pushSpectrogramFrame; reference-shifting would alias all rows onto
  // the newest frame and wipe the scroll history).
  spectrogram = pushSpectrogramFrame(spectrogram, numRows, freqData);
  scratch.spectrogram = spectrogram;

  // DIAGNOSTIC (FP_SPECTRO_TEST=1, dev builds only): overwrite the newest row
  // with a known 4-quadrant brightness pattern to verify frequency mapping:
  //   left 1/4 = 255 (loudest) -> right 1/4 = 0 (silent)
  const spectroTestWindow = window as unknown as { __FP_SPECTRO_TEST?: boolean };
  if (import.meta.env.DEV && spectroTestWindow.__FP_SPECTRO_TEST) {
    const testRow = spectrogram[numRows - 1]!;
    const q = bufferLen / 4;
    for (let i = 0; i < bufferLen; i++) {
      testRow[i] = i < q ? 255 : i < q * 2 ? 170 : i < q * 3 ? 85 : 0;
    }
  }

  // ── Render spectrogram via putImageData at device-pixel resolution ──
  // Reuse the ImageData buffer across frames (only realloc on size change).
  // dpr MUST match sizeCanvas' cap (min(devicePixelRatio, 1.5)) — putImageData
  // writes raw device pixels and clips at the canvas backing store.
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const dw = Math.round(W * dpr);
  const dh = Math.round(H * dpr);
  const dmTop = Math.round(18 * dpr);
  const dmBottom = Math.round(42 * dpr);
  const dmLeft = Math.round(12 * dpr);
  const dmRight = Math.round(12 * dpr);
  const dplotW = dw - dmLeft - dmRight;
  const dplotH = dh - dmTop - dmBottom;
  if (dplotW <= 0 || dplotH <= 0) return;

  let imageData = scratch.imageData;
  if (!imageData || imageData.width !== dplotW || imageData.height !== dplotH) {
    imageData = ctx.createImageData(dplotW, dplotH);
    scratch.imageData = imageData;
  }
  const pixels = imageData.data;

  // Log-frequency column → FFT bin map (precomputed; see getLogBinMap).
  // Below ~150 Hz one bin covers many columns, so the bass shows as flat
  // blocks however the value is read — the resolution there is the FFT's, not
  // the mapping's (see the quality tiers). Reading the mapped bin is therefore
  // the honest rendering: no interpolation invents detail the FFT lacks.
  const binForColumn = getLogBinMap(dplotW, bufferLen, sampleRate);
  // Build one row into scratch and blit it, instead of writing every pixel in
  // a nested (row, column, duplicate-line) loop. The old shape wrote each
  // logical row dRowH times — 2x the pixels at 1.5x DPR — and cost ~3.3 ms a
  // frame; blitting a prepared row brings that to ~1 ms.
  if (scratch.row.length < dplotW * 4) scratch.row = new Uint8ClampedArray(dplotW * 4);
  for (let row = 0; row < numRows; row++) {
    const srcRow = spectrogram[row];

    for (let px = 0; px < dplotW; px++) {
      const srcVal = srcRow![binForColumn![px]!]!;
      const lo = srcVal * 4;
      const o = px * 4;
      scratch.row[o] = SPECTRO_LUT[lo]!;
      scratch.row[o + 1] = SPECTRO_LUT[lo + 1]!;
      scratch.row[o + 2] = SPECTRO_LUT[lo + 2]!;
      scratch.row[o + 3] = 255;
    }

    // row 0 is the oldest frame. Paint it into the band [y0, y1) so the whole
    // plot is covered exactly once with no gaps or repeated writes.
    const y0 = Math.round(((numRows - 1 - row) / numRows) * dplotH);
    const y1 = row === 0 ? dplotH : Math.round(((numRows - row) / numRows) * dplotH);
    if (y1 <= y0) continue;
    const blit = scratch.row.subarray(0, dplotW * 4);
    const base = y0 * dplotW * 4;
    for (let y = y0; y < y1; y++) {
      pixels.set(blit, base + (y - y0) * dplotW * 4);
    }
  }

  ctx.putImageData(imageData, dmLeft, dmTop);

  // Grid overlay
  ctx.strokeStyle = 'rgba(13, 122, 65, 0.10)';
  ctx.lineWidth = 0.5;
  for (let i = 1; i < 8; i++) {
    const y = Math.round(marginTop + (plotH / 8) * i) + 0.5;
    ctx.beginPath();
    ctx.moveTo(marginLeft, y);
    ctx.lineTo(W - marginRight, y);
    ctx.stroke();
  }

  // Frequency labels
  const freqY = H - 14;
  ctx.font = '9px ' + monoFontStack();
  ctx.fillStyle = LABEL_COLOR;
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'center';
  // Frequency labels — placed through the same log mapping the pixels use, so
  // each label sits on the band it names.
  const freqLabels: Array<{ hz: string; xFrac: number; align?: CanvasTextAlign }> = [
    { hz: '20',  xFrac: logFracOfFreq(20), align: 'left' },
    { hz: '100', xFrac: logFracOfFreq(100) },
    { hz: '500', xFrac: logFracOfFreq(500) },
    { hz: '2k',  xFrac: logFracOfFreq(2000) },
    { hz: '8k',  xFrac: logFracOfFreq(8000) },
    { hz: '20k', xFrac: logFracOfFreq(20000), align: 'right' },
  ];
  freqLabels.forEach(({ hz, xFrac, align }) => {
    ctx.textAlign = align ?? 'center';
    ctx.fillText(hz, marginLeft + plotW * xFrac, freqY);
  });
  ctx.textAlign = 'right';
  ctx.fillStyle = LABEL_DIM;
  ctx.fillText('Hz', W - marginRight, freqY);

  // Time labels on right edge
  ctx.textAlign = 'left';
  ctx.font = '7px ' + monoFontStack();
  ctx.fillStyle = LABEL_DIM;
  ctx.fillText('now', W - marginRight + 4, marginTop + 8);
  ctx.fillText('←', W - marginRight + 4, marginTop + plotH);

  // Peak indicator (P2: loop instead of Math.max(...) spread per frame)
  let maxFreq = 0;
  for (let i = 0; i < freqData.length; i++) {
    const value = freqData[i]!;
    if (value > maxFreq) maxFreq = value;
  }
  const peakW = Math.min((maxFreq / 255) * plotW, plotW);
  ctx.fillStyle = `rgba(197, 54, 31, ${0.15 + (maxFreq / 255) * 0.5})`;
  ctx.fillRect(marginLeft, H - 3, peakW, 1.5);
}

// ═══════════════════════════════════════════════════════════════
//  No signal / idle
// ═══════════════════════════════════════════════════════════════

function drawNoSignal(ctx: CanvasRenderingContext2D, W: number, H: number): void {
  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = LABEL_DIM;
  ctx.font = '11px ' + monoFontStack();
  ctx.textAlign = 'center';
  ctx.fillText('NO SIGNAL', W / 2, H / 2);
}

// ═══════════════════════════════════════════════════════════════
//  Drawing functions (waveform mode)
// ═══════════════════════════════════════════════════════════════

function drawGrid(ctx: CanvasRenderingContext2D, W: number, _H: number, wfTop: number, wfH: number, spTop: number, spH: number, spBaseline: number): void {
  const wfBot = wfTop + wfH;
  const spBot = spTop + spH;
  const gridVCount = 16;

  // The waveform panel's x axis IS linear time, so its divisions are even.
  ctx.strokeStyle = GRID_COLOR;
  ctx.lineWidth = 0.5;
  for (let i = 1; i < gridVCount; i++) {
    const x = Math.round((W / gridVCount) * i) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, wfTop); ctx.lineTo(x, wfBot); ctx.stroke();
  }

  // The spectrum panel's x axis is LOG frequency, so its divisions have to be
  // log-spaced too. They used to reuse the even spacing above, which put the
  // lines at 29/46/71/110/170/263/408 Hz — numbers nothing else on the panel
  // refers to — while the bars and labels sat on 20/100/500/2k/8k/20k. The grid
  // therefore marked nothing; it just implied a linear axis the data does not
  // have. Same mapping as the bars and labels, so all three agree.
  const spInset = 10;
  const spPlotW = W - spInset * 2;
  [100, 500, 2000, 8000].forEach((hz) => {
    const x = Math.round(spInset + spPlotW * logFracOfFreq(hz)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, spTop); ctx.lineTo(x, spBot); ctx.stroke();
  });

  const wfMid = wfTop + wfH / 2;
  ctx.strokeStyle = GRID_COLOR;
  ctx.lineWidth = 0.5;
  [0.25, 0.75].forEach(ratio => {
    const y = Math.round(wfTop + wfH * ratio) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  });
  ctx.strokeStyle = GRID_MAJOR;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(wfMid) + 0.5);
  ctx.lineTo(W, Math.round(wfMid) + 0.5);
  ctx.stroke();

  [0.25, 0.5, 0.75].forEach(ratio => {
    const y = Math.round(spTop + spH * (1 - ratio)) + 0.5;
    ctx.strokeStyle = GRID_COLOR;
    ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  });

  ctx.strokeStyle = GRID_MAJOR;
  ctx.lineWidth = 0.6;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(spBaseline) + 0.5);
  ctx.lineTo(W, Math.round(spBaseline) + 0.5);
  ctx.stroke();
}

// Min/max envelope scratch buffers (module-level, sized on demand)
function drawWaveform(ctx: CanvasRenderingContext2D, timeData: Uint8Array, W: number, wfTop: number, wfH: number, scratch: WaveformScratch): void {
  const midY = wfTop + wfH / 2;
  const amplitude = wfH * 0.46;
  // The analyser handed us fftSize samples (46-371 ms depending on the quality
  // tier). Only the newest WAVEFORM_WINDOW_SAMPLES are drawn, so the trace
  // looks the same at every tier; the spectrum still gets the full window.
  const { offset, length: n } = waveformWindow(timeData.length, WAVEFORM_WINDOW_SAMPLES);
  const cols = Math.max(1, Math.round(W));
  let waveMin = scratch.waveMin;
  let waveMax = scratch.waveMax;
  if (!waveMin || waveMin.length !== cols || !waveMax || waveMax.length !== cols) {
    waveMin = new Float32Array(cols);
    waveMax = new Float32Array(cols);
    scratch.waveMin = waveMin;
    scratch.waveMax = waveMax;
  }
  const minEnv = waveMin;
  const maxEnv = waveMax;

  // One min/max pair per pixel column instead of one sampled point. Drawing
  // every Nth sample aliases: at 1.5x DPR on an 800px panel the trace only
  // reads ~6.8 of every 8192 samples, an effective rate of ~6.5 kHz — so a
  // 4 kHz tone folded down on screen and a 12 kHz tone showed up as a phantom
  // ~900 Hz wave. The envelope keeps the band a real dense signal occupies,
  // which is also what makes it read as "louder" rather than "differently
  // shaped" as the frequency rises.
  const perCol = n / cols;
  for (let px = 0; px < cols; px++) {
    const relStart = Math.floor(px * perCol);
    const relEnd = px === cols - 1 ? n : Math.min(n, Math.max(relStart + 1, Math.floor((px + 1) * perCol)));
    const start = offset + relStart;
    const end = offset + relEnd;
    let lo = timeData[start]!;
    let hi = lo;
    for (let i = start + 1; i < end; i++) {
      const v = timeData[i]!;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    minEnv[px] = midY + (lo / 128.0 - 1) * amplitude;
    maxEnv[px] = midY + (hi / 128.0 - 1) * amplitude;
  }

  const buildPath = () => {
    ctx.beginPath();
    ctx.moveTo(0, maxEnv[0]!);
    for (let px = 1; px < cols; px++) ctx.lineTo(px, maxEnv[px]!);
    for (let px = cols - 1; px >= 0; px--) ctx.lineTo(px, minEnv[px]!);
    ctx.lineTo(0, maxEnv[0]!);
    ctx.closePath();
  };

  ctx.strokeStyle = WAVEFORM_GLOW;
  ctx.lineWidth = 4;
  buildPath();
  ctx.stroke();
  ctx.fillStyle = WAVEFORM_GLOW;
  ctx.fill();

  ctx.strokeStyle = WAVEFORM_COLOR;
  ctx.lineWidth = 0.9;
  buildPath();
  ctx.fillStyle = 'rgba(197, 54, 31, 0.55)';
  ctx.fill();
  ctx.stroke();
}

function drawSpectrum(ctx: CanvasRenderingContext2D, dataArray: Uint8Array, W: number, spTop: number, spH: number, sampleRate: number, scratch: WaveformScratch): void {
  const barCount = 128;
  const totalW = W - 20;
  const startX = 10;
  const barW = (totalW / barCount) * 0.68;
  const gapW = (totalW / barCount) * 0.32;
  const binForColumn = getLogBinMap(barCount, dataArray.length, sampleRate);

  // Bars are cut on the same log axis the labels use: a linear split would
  // give the whole 10-20 kHz range the same visual weight as 20-40 Hz.
  // Below ~150 Hz one FFT bin still spans a group of these bars, so the bass
  // repeats a single measurement — that granularity is the FFT's, not the
  // mapping's (see ANALYSIS_FFT_SIZE), and no amount of per-bar blending adds
  // information the analyser never measured.
  // Reused rather than allocated: this ran once per frame.
  let bars = scratch.bars;
  if (!bars || bars.length !== barCount) {
    bars = new Float64Array(barCount);
    scratch.bars = bars;
  }
  const levels = bars;
  for (let i = 0; i < barCount; i++) {
    const binLo = binForColumn[i]!;
    const binHi = i + 1 < barCount ? Math.max(binForColumn[i + 1]!, binLo + 1) : dataArray.length;
    let sum = 0;
    let n = 0;
    for (let j = binLo; j < binHi && j < dataArray.length; j++) { sum += dataArray[j]!; n++; }
    levels[i] = n ? sum / n : 0;
  }

  for (let i = 0; i < barCount; i++) {
    const avg = levels[i]!;
    const barH = (avg / 255) * spH;
    const x = startX + i * (barW + gapW);
    const y = spTop + spH - barH;

    const t = avg / 255;
    const r = Math.round(45 + t * 75);
    const g = Math.round(100 + t * 50);
    const b = Math.round(195 + t * 35);
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fillRect(x, y, Math.max(barW, 1.5), barH);
  }
}

function drawLabels(ctx: CanvasRenderingContext2D, W: number, _H: number, wfTop: number, wfH: number, spBaseline: number): void {
  ctx.font = '10px ' + monoFontStack();
  ctx.textBaseline = 'middle';

  const wfMid = wfTop + wfH / 2;
  ctx.fillStyle = LABEL_DIM;
  ctx.textAlign = 'left';
  ctx.fillText('L', 12, wfMid);
  ctx.textAlign = 'right';
  ctx.fillText('R', W - 12, wfMid);

  const ampTop = wfTop + wfH * 0.04;
  const ampBot = wfTop + wfH * 0.96;
  ctx.strokeStyle = LABEL_DIM;
  ctx.lineWidth = 0.5;
  ctx.beginPath(); ctx.moveTo(8, ampTop); ctx.lineTo(16, ampTop); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(8, ampBot); ctx.lineTo(16, ampBot); ctx.stroke();
  ctx.font = '7px ' + monoFontStack();
  ctx.textAlign = 'left';
  ctx.fillText('+1', 18, ampTop);
  ctx.fillText('−1', 18, ampBot);

  const divY = wfTop + wfH;
  ctx.strokeStyle = GRID_MAJOR;
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.moveTo(10, Math.round(divY) + 0.5);
  ctx.lineTo(W - 10, Math.round(divY) + 0.5);
  ctx.stroke();

  const freqY = spBaseline + 14;
  ctx.font = '9px ' + monoFontStack();
  ctx.fillStyle = LABEL_COLOR;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  const freqLabels: Array<{ hz: string; xFrac: number; align?: CanvasTextAlign }> = [
    { hz: '20',  xFrac: logFracOfFreq(20), align: 'left' },
    { hz: '100', xFrac: logFracOfFreq(100) },
    { hz: '500', xFrac: logFracOfFreq(500) },
    { hz: '2k',  xFrac: logFracOfFreq(2000) },
    { hz: '8k',  xFrac: logFracOfFreq(8000) },
    // The last label sits exactly on the plot's right edge; centred, half of it
    // hung outside the panel. Anchor the ends inward instead.
    { hz: '20k', xFrac: logFracOfFreq(20000), align: 'right' },
  ];
  freqLabels.forEach(({ hz, xFrac, align }) => {
    ctx.textAlign = align ?? 'center';
    ctx.fillText(hz, 10 + (W - 20) * xFrac, freqY);
  });
  ctx.textAlign = 'right';
  ctx.fillStyle = LABEL_DIM;
  ctx.fillText('Hz', W - 12, freqY);

}
