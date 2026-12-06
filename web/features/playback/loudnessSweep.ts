// The background loudness sweep, kept free of React.
//
// Measuring a track means decoding it (hundreds of milliseconds to seconds), so
// the shell handles a small batch per call and the renderer loops. This module
// is that loop: it is deliberately pure apart from the injected `analyze` and
// `sleep`, which makes the stop conditions testable without a renderer, a
// native bridge or a real audio file.
//
// Stop conditions, in order:
//   * the caller cancelled (component unmounted, feature turned off);
//   * nothing is left pending;
//   * two consecutive batches made no progress. That happens when every
//     remaining row fails to decode: the shell marks each one failed, so a
//     third call would return the same rows — a busy loop with no work done.
//
// `retryFailed` is a user-facing intent ("Analyze now" retries files an older
// build could not decode), not a per-batch flag: it is sent once, then cleared.

import { normalizeLoudnessStatus, type LoudnessStatus } from '@/features/playback/loudness';

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drive `analyze` until the library is covered.
 *
 * @param {object} options
 * @param {(params: {limit: number, retryFailed: boolean}) => Promise<object>} options.analyze
 * @param {number} [options.batchSize]
 * @param {boolean} [options.retryFailed] clear the shell's failed flags first
 * @param {() => boolean} [options.isCancelled]
 * @param {(status: object, result: object) => void} [options.onProgress]
 * @param {(rows: Array<object>) => void} [options.onRows]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {number} [options.maxIdleBatches]
 * @returns {Promise<{total: number, measured: number, pending: number}>}
 */
export interface LoudnessSweepOptions {
  analyze?: (params: { limit: number; retryFailed: boolean }) => Promise<unknown>;
  batchSize?: number;
  retryFailed?: boolean;
  isCancelled?: () => boolean;
  onProgress?: (status: LoudnessStatus, result: unknown) => void;
  onRows?: (rows: LoudnessRow[]) => void;
  sleep?: (ms: number) => Promise<void>;
  maxIdleBatches?: number;
  maxBatches?: number;
}

/** One measured row, as the shell reports it back after a batch. */
export interface LoudnessRow {
  id: number;
  loudness_lufs: number;
  loudness_peak?: number | null;
}

/** Narrow one `updated` entry from a bridge reply. Invalid rows are skipped. */
function isLoudnessRow(value: unknown): value is LoudnessRow {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'number' && Number.isFinite(row.loudness_lufs);
}

export async function runLoudnessSweep({
  analyze,
  batchSize = 2,
  retryFailed = false,
  isCancelled = () => false,
  onProgress = () => {},
  onRows = () => {},
  sleep = defaultSleep,
  maxIdleBatches = 2,
  maxBatches = 10_000,
}: LoudnessSweepOptions = {}) {
  if (typeof analyze !== 'function') throw new Error('runLoudnessSweep requires an analyze function');
  const limit = Math.min(Math.max(Math.trunc(batchSize) || 1, 1), 10);

  let status = normalizeLoudnessStatus(null);
  let retry = !!retryFailed;
  let idleBatches = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    if (isCancelled()) break;

    const result = await analyze({ limit, retryFailed: retry });
    retry = false;

    if (!result || typeof result !== 'object') {
      throw new Error('loudness analysis returned no result');
    }
    const reply = result as Record<string, unknown>;

    status = normalizeLoudnessStatus(reply);
    onProgress(status, reply);

    const updated = Array.isArray(reply.updated) ? reply.updated.filter(isLoudnessRow) : [];
    if (updated.length > 0) onRows(updated);

    if (status.pending <= 0) break;

    const analyzed = Number(reply.analyzed);
    if (!Number.isFinite(analyzed) || analyzed <= 0) {
      idleBatches += 1;
      if (idleBatches >= maxIdleBatches) break;
      // Let a failed decode settle before asking for the next batch; without
      // this, a library of undecodable files spins as fast as the bridge can
      // answer.
      await sleep(250);
    } else {
      idleBatches = 0;
    }
  }

  return status;
}
