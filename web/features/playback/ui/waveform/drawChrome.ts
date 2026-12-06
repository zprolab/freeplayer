// Static panel chrome: grid lines, axis labels, and the idle "NO SIGNAL" frame.
// Everything here is a pure function of the canvas size and the panel layout, so
// it can be drawn in any order relative to the data-dependent layers as long as
// the call sites keep their existing order inside the frame.
import { monoFontStack } from '@/utils/fonts';
import { FREQ_LABELS, logFracOfFreq } from './axis';
import {
  BG_COLOR,
  GRID_COLOR,
  GRID_MAJOR,
  LABEL_COLOR,
  LABEL_DIM,
} from './constants';

export function drawGrid(ctx: CanvasRenderingContext2D, W: number, _H: number, wfTop: number, wfH: number, spTop: number, spH: number, spBaseline: number): void {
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

export function drawLabels(ctx: CanvasRenderingContext2D, W: number, _H: number, wfTop: number, wfH: number, spBaseline: number): void {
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
  FREQ_LABELS.forEach(({ hz, xFrac, align }) => {
    ctx.textAlign = align ?? 'center';
    ctx.fillText(hz, 10 + (W - 20) * xFrac, freqY);
  });
  ctx.textAlign = 'right';
  ctx.fillStyle = LABEL_DIM;
  ctx.fillText('Hz', W - 12, freqY);
}

export function drawNoSignal(ctx: CanvasRenderingContext2D, W: number, H: number): void {
  ctx.fillStyle = BG_COLOR;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = LABEL_DIM;
  ctx.font = '11px ' + monoFontStack();
  ctx.textAlign = 'center';
  ctx.fillText('NO SIGNAL', W / 2, H / 2);
}
