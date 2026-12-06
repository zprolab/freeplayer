// Spectrogram (waterfall heatmap) mode: one full-panel frame. The history ring
// lives in the caller's per-instance scratch and is shifted one row per frame;
// the ImageData buffer is written at device-pixel resolution and blitted with
// putImageData, then the log-frequency grid and labels are overlaid on top.
import { monoFontStack } from '@/utils/fonts';
import { pushSpectrogramFrame } from '@/utils/spectrogram';
import { FREQ_LABELS, getLogBinMap } from './axis';
import {
  BG_COLOR,
  LABEL_COLOR,
  LABEL_DIM,
  MAX_SPECTROGRAM_ROWS,
  MIN_SPECTROGRAM_ROWS,
} from './constants';
import { SPECTRO_LUT } from './palette';
import type { WaveformScratch } from './scratch';

export function drawSpectrogramMode(ctx: CanvasRenderingContext2D, freqData: Uint8Array, bufferLen: number, W: number, H: number, sampleRate: number, scratch: WaveformScratch): void {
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
  FREQ_LABELS.forEach(({ hz, xFrac, align }) => {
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
