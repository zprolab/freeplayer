import { describe, expect, it } from 'vitest';

import {
  buildShuffleOrder,
  computeNextIndex,
  computePrevIndex,
  shuffleArray,
  type PlayMode,
} from '@next/domain/playback/queue';

/** Rich track type: the helpers must stay generic over callers' track shape. */
interface TestTrack {
  id: number;
  title: string;
}

const tracks: TestTrack[] = [
  { id: 1, title: 'A' },
  { id: 2, title: 'B' },
  { id: 3, title: 'C' },
  { id: 4, title: 'D' },
];

const ids = (list: readonly TestTrack[]): number[] => list.map((track) => track.id);

/** Deterministic stand-in for Math.random: always selects the middle. */
const fixedRng = (): number => 0.5;

const emptyQueue: TestTrack[] = [];
const noShuffleOrder: TestTrack[] = [];

describe('shuffleArray', () => {
  it('returns a permutation of the input without mutating it', () => {
    const input = [...tracks];
    const shuffled = shuffleArray(input);

    expect(shuffled).toHaveLength(tracks.length);
    expect(ids(shuffled).sort()).toEqual([1, 2, 3, 4]);
    // The input keeps its original order and objects (no in-place swaps).
    expect(ids(input)).toEqual([1, 2, 3, 4]);
    expect(input).not.toBe(shuffled);
  });

  it('is deterministic when an RNG is injected', () => {
    // Fisher–Yates with j = floor(0.5 * (i + 1)) over [1,2,3,4]:
    // i=3 swaps 4/3, i=2 swaps 4/2, i=1 is a no-op → [1,4,2,3].
    expect(ids(shuffleArray(tracks, fixedRng))).toEqual([1, 4, 2, 3]);
    expect(ids(shuffleArray(tracks, fixedRng))).toEqual(ids(shuffleArray(tracks, fixedRng)));
  });

  it('handles empty and single-element arrays', () => {
    expect(shuffleArray([])).toEqual([]);
    expect(ids(shuffleArray(tracks.slice(0, 1)))).toEqual([1]);
  });
});

describe('buildShuffleOrder', () => {
  it('seeds the current track first and every other track exactly once', () => {
    const order = buildShuffleOrder(tracks, 3);

    expect(order).toHaveLength(tracks.length);
    expect(order[0]?.id).toBe(3);
    expect(ids(order).sort()).toEqual([1, 2, 3, 4]);
    // The head is the caller's own track object, not a copy.
    expect(order[0]).toBe(tracks[2]);
  });

  it('returns the whole shuffled list when the current id is unknown', () => {
    const order = buildShuffleOrder(tracks, 99);
    expect(order).toHaveLength(tracks.length);
    expect(ids(order).sort()).toEqual([1, 2, 3, 4]);
  });

  it('returns an empty order for an empty track list', () => {
    expect(buildShuffleOrder(emptyQueue, 1)).toEqual([]);
  });
});

describe('computeNextIndex', () => {
  const nextArgs = (queueIndex: number, playMode: PlayMode, shuffledQueue: readonly TestTrack[]) => ({
    queue: tracks,
    queueIndex,
    playMode,
    shuffledQueue,
  });

  it('advances in sequential mode and wraps after the last track', () => {
    expect(computeNextIndex(nextArgs(0, 'sequential', noShuffleOrder))).toEqual({
      nextIdx: 1,
      reshuffled: null,
    });
    expect(computeNextIndex(nextArgs(2, 'sequential', noShuffleOrder)).nextIdx).toBe(3);
    // Last track: wraps to the head (sequential is "list loop" in the UI).
    expect(computeNextIndex(nextArgs(3, 'sequential', noShuffleOrder)).nextIdx).toBe(0);
  });

  it('does not special-case repeat-one; the caller restarts the current track', () => {
    // Legacy parity: usePlayback checks repeat-one before asking for a next
    // index, so this helper keeps the sequential rule for that mode.
    expect(computeNextIndex(nextArgs(1, 'repeat-one', noShuffleOrder)).nextIdx).toBe(2);
  });

  it('returns -1 for an empty queue', () => {
    expect(
      computeNextIndex({ queue: emptyQueue, queueIndex: 0, playMode: 'sequential', shuffledQueue: [] }),
    ).toEqual({ nextIdx: -1, reshuffled: null });
    expect(
      computeNextIndex({ queue: emptyQueue, queueIndex: 0, playMode: 'shuffle', shuffledQueue: [] }),
    ).toEqual({ nextIdx: -1, reshuffled: null });
  });

  it('follows the stored shuffle order', () => {
    // Stored order ids [3,1,4,2]; current queue index 0 is id 1 at position 1,
    // so the next entry is id 4 at queue index 3.
    const shuffled = [tracks[2]!, tracks[0]!, tracks[3]!, tracks[1]!];
    const result = computeNextIndex(nextArgs(0, 'shuffle', shuffled));

    expect(result.nextIdx).toBe(3);
    expect(result.reshuffled).toBeNull();
  });

  it('wraps to the head of the same shuffle order (no mid-cycle re-roll)', () => {
    // The order equals the queue order, so the current (last) track wraps to
    // the head instead of re-rolling and repeating what was just played.
    const shuffled = [...tracks];
    const result = computeNextIndex(nextArgs(3, 'shuffle', shuffled));

    expect(result.nextIdx).toBe(0);
    expect(result.reshuffled).toBeNull();
  });

  it('falls back to the queue as the order when no shuffle order is stored', () => {
    expect(computeNextIndex(nextArgs(1, 'shuffle', noShuffleOrder)).nextIdx).toBe(2);
    expect(computeNextIndex(nextArgs(3, 'shuffle', noShuffleOrder)).nextIdx).toBe(0);
  });

  it('returns -1 when the stored order no longer contains the current track', () => {
    // The queue was replaced: advancing from findIndex === -1 would play an
    // unrelated track, so skip instead.
    const stale = [tracks[2]!, tracks[3]!];
    expect(computeNextIndex(nextArgs(0, 'shuffle', stale))).toEqual({
      nextIdx: -1,
      reshuffled: null,
    });
  });

  it('returns -1 when the stored order points at a track absent from the queue', () => {
    const foreign: TestTrack = { id: 99, title: 'Foreign' };
    const shuffled = [tracks[0]!, foreign];
    expect(computeNextIndex(nextArgs(0, 'shuffle', shuffled)).nextIdx).toBe(-1);
  });
});

describe('computePrevIndex', () => {
  const prevArgs = (
    queueIndex: number,
    currentTime: number,
    playMode: PlayMode,
    shuffledQueue: readonly TestTrack[],
  ) => ({ queue: tracks, queueIndex, currentTime, playMode, shuffledQueue });

  it('restarts the current track after more than 3s of playback', () => {
    expect(computePrevIndex(prevArgs(1, 4, 'sequential', noShuffleOrder)).prevIdx).toBe(1);
    // Exactly 3s is not "more than 3s": it still steps back.
    expect(computePrevIndex(prevArgs(1, 3, 'sequential', noShuffleOrder)).prevIdx).toBe(0);
  });

  it('steps to the previous track in sequential mode', () => {
    expect(computePrevIndex(prevArgs(2, 1, 'sequential', noShuffleOrder)).prevIdx).toBe(1);
  });

  it('wraps to the last track before the first', () => {
    expect(computePrevIndex(prevArgs(0, 1, 'sequential', noShuffleOrder)).prevIdx).toBe(3);
  });

  it('returns -1 for an empty queue', () => {
    expect(
      computePrevIndex({ queue: emptyQueue, queueIndex: 0, currentTime: 1, playMode: 'sequential', shuffledQueue: [] }),
    ).toEqual({ prevIdx: -1 });
    expect(
      computePrevIndex({ queue: emptyQueue, queueIndex: 0, currentTime: 1, playMode: 'shuffle', shuffledQueue: [] }),
    ).toEqual({ prevIdx: -1 });
  });

  it('steps back through the shuffled order', () => {
    // Stored order ids [3,1,4,2]; current queue index 1 is id 2 at position 3,
    // so the previous entry is id 4 at queue index 3.
    const shuffled = [tracks[2]!, tracks[0]!, tracks[3]!, tracks[1]!];
    expect(computePrevIndex(prevArgs(1, 1, 'shuffle', shuffled)).prevIdx).toBe(3);
  });

  it('wraps to the last shuffled track when the current one is at the head', () => {
    // Current queue index 2 is id 3 at shuffled position 0 → last entry id 2.
    const shuffled = [tracks[2]!, tracks[0]!, tracks[3]!, tracks[1]!];
    expect(computePrevIndex(prevArgs(2, 1, 'shuffle', shuffled)).prevIdx).toBe(1);
  });

  it('returns -1 when the stored order no longer contains the current track', () => {
    const stale = [tracks[2]!, tracks[3]!];
    expect(computePrevIndex(prevArgs(0, 1, 'shuffle', stale))).toEqual({ prevIdx: -1 });
  });
});
