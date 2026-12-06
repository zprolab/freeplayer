// Time-domain waveform layer (the oscilloscope trace in waveform mode).
// Min/max envelope scratch buffers are per-instance and sized on demand.
import { WAVEFORM_WINDOW_SAMPLES, waveformWindow } from '@/domain/playback/waveform';
import { WAVEFORM_COLOR, WAVEFORM_GLOW } from './constants';
import type { WaveformScratch } from './scratch';

export function drawWaveform(ctx: CanvasRenderingContext2D, timeData: Uint8Array, W: number, wfTop: number, wfH: number, scratch: WaveformScratch): void {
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
