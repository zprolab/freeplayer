import { describe, it, expect, vi } from 'vitest';
import { runLoudnessSweep } from '@/features/playback/loudnessSweep';

// The sweep is the loop that turns the shell's small batches into "measure the
// library". Its stop conditions are what keep a library of undecodable files
// from spinning forever, so they are tested directly rather than through React.
describe('runLoudnessSweep', () => {
  it('measures until nothing is pending and reports row updates', async () => {
    const batches = [
      { total: 5, measured: 1, pending: 4, analyzed: 2, updated: [
        { id: 1, loudness_lufs: -17.2, loudness_peak: 0.8 },
        { id: 2, loudness_lufs: -21.4, loudness_peak: 0.5 },
      ] },
      { total: 5, measured: 3, pending: 2, analyzed: 2, updated: [
        { id: 3, loudness_lufs: -19, loudness_peak: 0.9 },
        { id: 4, loudness_lufs: -16, loudness_peak: 0.4 },
      ] },
      { total: 5, measured: 5, pending: 0, analyzed: 1, updated: [
        { id: 5, loudness_lufs: -18, loudness_peak: 0.7 },
      ] },
    ];
    const analyze = vi.fn(async () => batches.shift());
    const onProgress = vi.fn();
    const onRows = vi.fn();

    const status = await runLoudnessSweep({ analyze, onProgress, onRows, sleep: async () => {} });

    expect(status).toEqual({ total: 5, measured: 5, pending: 0, failed: 0 });
    expect(analyze).toHaveBeenCalledTimes(3);
    expect(analyze).toHaveBeenNthCalledWith(1, { limit: 2, retryFailed: false });
    expect(onRows).toHaveBeenCalledTimes(3);
    expect(onRows.mock.calls[0][0]).toHaveLength(2);
    expect(onProgress).toHaveBeenCalledTimes(3);
  });

  it('sends retryFailed once, then asks for normal work', async () => {
    const analyze = vi.fn()
      .mockResolvedValueOnce({ total: 1, measured: 0, pending: 1, analyzed: 0 })
      .mockResolvedValueOnce({ total: 1, measured: 1, pending: 0, analyzed: 1 });
    await runLoudnessSweep({ analyze, retryFailed: true, batchSize: 5, sleep: async () => {} });
    expect(analyze).toHaveBeenNthCalledWith(1, { limit: 5, retryFailed: true });
    expect(analyze).toHaveBeenNthCalledWith(2, { limit: 5, retryFailed: false });
  });

  it('stops after two idle batches instead of spinning on undecodable files', async () => {
    // The shell marks each failure, so `pending` eventually reaches 0, but a
    // reply that reports no progress twice must end the loop as well.
    const analyze = vi.fn(async () => ({ total: 3, measured: 1, pending: 2, analyzed: 0, failed: 2 }));
    const sleep = vi.fn(async () => {});
    const status = await runLoudnessSweep({ analyze, sleep });
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
    expect(status.pending).toBe(2);
  });

  it('resets the idle counter when a batch makes progress again', async () => {
    const replies = [
      { total: 2, measured: 0, pending: 2, analyzed: 0 },
      { total: 2, measured: 1, pending: 1, analyzed: 1 },
      { total: 2, measured: 2, pending: 0, analyzed: 1 },
    ];
    const analyze = vi.fn(async () => replies.shift());
    await runLoudnessSweep({ analyze, sleep: async () => {} });
    expect(analyze).toHaveBeenCalledTimes(3);
  });

  it('honours cancellation between batches', async () => {
    let calls = 0;
    const analyze = vi.fn(async () => {
      calls += 1;
      return { total: 10, measured: calls, pending: 10 - calls, analyzed: 1 };
    });
    const status = await runLoudnessSweep({
      analyze,
      isCancelled: () => calls >= 2,
      sleep: async () => {},
    });
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(status.pending).toBe(8);
  });

  it('drops rows that cannot be applied to the library', async () => {
    const analyze = vi.fn(async () => ({
      total: 4, measured: 1, pending: 3, analyzed: 1,
      updated: [
        { id: 7, loudness_lufs: -18, loudness_peak: 0.5 },
        { id: 'nope', loudness_lufs: -18 },
        { id: 8, loudness_lufs: null },
        { loudness_lufs: -18 },
      ],
    }));
    const onRows = vi.fn();
    await runLoudnessSweep({ analyze, onRows, sleep: async () => {} });
    expect(onRows).toHaveBeenCalledWith([{ id: 7, loudness_lufs: -18, loudness_peak: 0.5 }]);
  });

  it('clamps an out-of-range batch size', async () => {
    const analyze = vi.fn(async () => ({ total: 1, measured: 1, pending: 0, analyzed: 1 }));
    await runLoudnessSweep({ analyze, batchSize: 99 });
    expect(analyze).toHaveBeenCalledWith({ limit: 10, retryFailed: false });
  });

  it('throws when the shell returns no result', async () => {
    await expect(runLoudnessSweep({ analyze: async () => null })).rejects.toThrow(/no result/);
  });
});
