// Log-spaced spectrum bar layer (bottom half of waveform mode).
import { getLogBinMap } from './axis';
import type { WaveformScratch } from './scratch';

export function drawSpectrum(ctx: CanvasRenderingContext2D, dataArray: Uint8Array, W: number, spTop: number, spH: number, sampleRate: number, scratch: WaveformScratch): void {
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
