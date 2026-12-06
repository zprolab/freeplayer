// Canvas lifecycle for the visualizer: analysis-quality resets, the
// resume-on-play wiring, DPR-aware sizing, and the requestAnimationFrame loop
// that reads the analyser and paints one frame per tick.
//
// Returns the canvas ref the component attaches; everything else (refs,
// scratch buffers, timer id) stays private to the hook.
import { useCallback, useEffect, useRef } from 'react';
import { audioEngine } from '@/features/playback/audio';
import { drawNoSignal } from './drawChrome';
import { drawSpectrogramMode } from './drawSpectrogramMode';
import { drawWaveformMode } from './drawWaveformMode';
import { createScratch, type WaveformScratch } from './scratch';

interface UseWaveformAnimationOptions {
  audioElement: HTMLAudioElement | null;
  trackId?: number | null;
  mode: string;
  quality: number;
}

export function useWaveformAnimation({ audioElement, trackId, mode, quality }: UseWaveformAnimationOptions) {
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

  return canvasRef;
}
