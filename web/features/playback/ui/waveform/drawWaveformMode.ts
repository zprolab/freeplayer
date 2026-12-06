// Waveform + spectrum mode: one full-panel frame (background, grid, trace,
// spectrum bars, labels, peak indicator). Drawing order must not change:
// later layers paint over earlier ones.
import { BG_COLOR, LAYOUT } from './constants';
import { drawGrid, drawLabels } from './drawChrome';
import { drawSpectrum } from './drawSpectrum';
import { drawWaveform } from './drawWaveform';
import type { WaveformScratch } from './scratch';

export function drawWaveformMode(ctx: CanvasRenderingContext2D, freqData: Uint8Array, timeData: Uint8Array, _bufferLen: number, W: number, H: number, sampleRate: number, scratch: WaveformScratch): void {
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
