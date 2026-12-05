// Waveform windowing — the pure part of the visualizer's time-domain plot.
//
// The analyser exposes fftSize samples of the recent signal, and fftSize is
// what Analysis Quality changes (2048 → 16384, i.e. 46 ms → 371 ms at 44.1
// kHz). The spectrum should follow that trade-off, but the WAVEFORM must not:
// with the whole buffer it showed 8x more audio at the same panel width, each
// pixel column averaged a wider slice and the trace turned into a smeared
// solid band. The wave therefore always plots the most recent
// WAVEFORM_WINDOW_SAMPLES, independent of the analysis tier.

/** Fixed waveform time window: 2048 samples = 46 ms at 44.1 kHz. */
export const WAVEFORM_WINDOW_SAMPLES = 2048;

/**
 * Locate the newest `windowSamples` in a buffer of `totalSamples`.
 *
 * Returns `{ offset, length }`: the slice to draw, relative to the buffer that
 * getByteTimeDomainData filled. Windows larger than the buffer are clamped so
 * a hypothetical smaller FFT cannot index out of range.
 */
export function waveformWindow(
  totalSamples: number,
  windowSamples: number = WAVEFORM_WINDOW_SAMPLES,
): { offset: number; length: number } {
  const total = Number.isFinite(totalSamples) && totalSamples > 0 ? Math.floor(totalSamples) : 0;
  const wanted =
    Number.isFinite(windowSamples) && windowSamples > 0 ? Math.floor(windowSamples) : WAVEFORM_WINDOW_SAMPLES;
  const length = Math.min(total, wanted);
  return { offset: total - length, length };
}
