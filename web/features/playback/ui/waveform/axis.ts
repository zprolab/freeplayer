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

export function logFracOfFreq(freq: number): number {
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
export function getLogBinMap(plotW: number, binCount: number, sampleRate: number): Int32Array {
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

// Frequency labels, placed through the same log mapping the pixels use so each
// label sits on the band it names. Shared by the spectrogram and the waveform
// panel's spectrum axis.
//
// The end labels sit exactly on the plot's edges; centred, half of each hung
// outside the panel, so they are anchored inward instead.
export interface FreqLabel {
  hz: string;
  xFrac: number;
  align?: CanvasTextAlign;
}

export const FREQ_LABELS: FreqLabel[] = [
  { hz: '20',  xFrac: logFracOfFreq(20), align: 'left' },
  { hz: '100', xFrac: logFracOfFreq(100) },
  { hz: '500', xFrac: logFracOfFreq(500) },
  { hz: '2k',  xFrac: logFracOfFreq(2000) },
  { hz: '8k',  xFrac: logFracOfFreq(8000) },
  { hz: '20k', xFrac: logFracOfFreq(20000), align: 'right' },
];
