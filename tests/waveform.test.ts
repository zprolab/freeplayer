import { describe, it, expect } from 'vitest';
import { waveformWindow, WAVEFORM_WINDOW_SAMPLES } from '@/domain/playback/waveform';

// Analysis Quality changes the analyser's fftSize (2048/8192/16384 samples =
// 46/186/371 ms at 44.1 kHz). The spectrum is supposed to follow that trade-off;
// the waveform is not. Before this split the trace read the whole fftSize buffer,
// so switching tiers reshaped the same audio (the 371 ms window turned it into a
// smeared solid band). These assertions pin the waveform to a fixed window no
// matter how large the analysis buffer gets.
describe('waveform time window', () => {
  it('is the 46 ms window of the shortest analysis tier', () => {
    expect(WAVEFORM_WINDOW_SAMPLES).toBe(2048);
  });

  it('always draws the NEWEST samples, fixed length across every fftSize tier', () => {
    const cases = [
      [2048, 0, 2048],      // Reactive
      [8192, 6144, 2048],   // Balanced
      [16384, 14336, 2048], // Precise
      [32768, 30720, 2048], // any future tier
    ];
    for (const [total, offset, length] of cases) {
      expect(waveformWindow(total), `total=${total}`).toEqual({ offset, length });
    }
  });

  it('clamps defensively when the buffer is smaller than the window', () => {
    expect(waveformWindow(1024)).toEqual({ offset: 0, length: 1024 });
    expect(waveformWindow(0)).toEqual({ offset: 0, length: 0 });
  });

  it('never returns a negative offset for junk input', () => {
    for (const total of [-1, NaN, undefined, 1.9]) {
      const { offset, length } = waveformWindow(total as number);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(length).toBeGreaterThanOrEqual(0);
    }
  });
});
