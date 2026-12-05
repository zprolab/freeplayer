// Typed port of the legacy playback queue helpers
// (src/features/playback/queue.js). Same semantics, but pure: no React, no DOM,
// no timers, no bridge access. The legacy implementations were extracted from
// the playback hook precisely so the next/prev index rules could be tested as
// the real code path; this file keeps that contract.
//
// The two invariants the legacy app learned the hard way, and which are
// preserved here:
//  1. The shuffle order is *seeded* once (on mode change / track click) and
//     advanced through without re-rolling. A mid-cycle re-roll repeated the
//     track just played and skipped tracks that never came up.
//  2. A stored order that no longer describes the queue is reported as -1
//     ("skip") rather than guessed at, because advancing from findIndex === -1
//     used to silently play shuffled[1] — an unrelated track.

/**
 * Play modes the legacy UI actually exposes (three buttons in PlayerBar.jsx):
 * list loop ('sequential', which wraps at the end), 'repeat-one' (handled by
 * the caller by restarting the current track) and 'shuffle'.
 *
 * Note: the legacy source contains no 'repeat' / 'repeat-all' mode; sequential
 * already loops the whole queue. This union matches the strings in use, so
 * persisted state and the plugin API value pass through unchanged.
 */
export type PlayMode = 'sequential' | 'repeat-one' | 'shuffle';

/** Minimal track shape: queue navigation only needs a stable identity. */
export interface QueueTrack {
  id: number;
}

/**
 * Fisher–Yates shuffle. Returns a new array; the input is never mutated.
 *
 * `rng` is injectable so tests can be deterministic. It follows Math.random's
 * contract: a value in [0, 1).
 */
export function shuffleArray<T>(array: readonly T[], rng: () => number = Math.random): T[] {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const current = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = current;
  }
  return shuffled;
}

/**
 * Build the play order for shuffle mode: `currentTrackId` first, then every
 * other track exactly once.
 *
 * Seeding the *current* track at the head (instead of leaving it wherever the
 * shuffle put it) is what makes one pass through the order cover the whole
 * queue exactly once. The legacy code previously swapped the head with the
 * clicked track, which left the old head inside the tail: it played twice per
 * cycle while another track never played at all.
 *
 * If the current id is not in `trackList` there is nothing to seed, so the
 * whole (shuffled) list is returned — the caller decides what that means.
 */
export function buildShuffleOrder<T extends { id: number }>(
  trackList: readonly T[],
  currentTrackId: number,
): T[] {
  const rest = trackList.filter((track) => track.id !== currentTrackId);
  const first = trackList.find((track) => track.id === currentTrackId);
  const shuffledRest = shuffleArray(rest);
  return first === undefined ? shuffledRest : [first, ...shuffledRest];
}

/**
 * Index into `queue` of the track to play next.
 *
 * - Empty queue: -1 (the caller should stop/skip; queue[-1] is never valid).
 * - Shuffle: follows the stored order, falling back to `queue` when no order is
 *   stored yet. Wraps to the head of that same order; no re-roll, no reshuffle
 *   result (kept as `null` so the caller's dispatch shape stays stable).
 * - Otherwise (sequential / repeat-one): next index, or 0 after the last track.
 *   repeat-one is intentionally not special-cased here — the hook restarts the
 *   current track before asking for a next index, exactly as in the legacy app.
 *
 * A stale stored order (the current track's id is not in it) yields -1 rather
 * than a guess, and so does an order entry whose id is missing from `queue`.
 */
export function computeNextIndex<T extends { id: number }>(args: {
  queue: readonly T[];
  queueIndex: number;
  playMode: PlayMode;
  shuffledQueue: readonly T[];
}): { nextIdx: number; reshuffled: null } {
  const { queue, queueIndex, playMode, shuffledQueue } = args;

  if (queue.length === 0) return { nextIdx: -1, reshuffled: null };

  if (playMode === 'shuffle') {
    const shuffled = shuffledQueue.length > 0 ? shuffledQueue : queue;
    const currentId = queue[queueIndex]?.id;
    const currentShuffledIdx = shuffled.findIndex((track) => track.id === currentId);
    // -1 means the stored order no longer describes this queue (the queue was
    // replaced). Advancing from -1 would land on shuffled[1]; bail out instead.
    if (currentShuffledIdx < 0) return { nextIdx: -1, reshuffled: null };

    // Wrap to the head of the same order: one pass covers the queue exactly
    // once, which a mid-transition re-roll could not guarantee.
    const nextShuffledIdx = (currentShuffledIdx + 1) % shuffled.length;
    const nextTrack = shuffled[nextShuffledIdx];
    // Unreachable for a non-empty order; keeps noUncheckedIndexedAccess honest.
    if (nextTrack === undefined) return { nextIdx: -1, reshuffled: null };
    return { nextIdx: queue.findIndex((track) => track.id === nextTrack.id), reshuffled: null };
  }

  return { nextIdx: queueIndex < queue.length - 1 ? queueIndex + 1 : 0, reshuffled: null };
}

/**
 * Index into `queue` of the track to play when "previous" is pressed.
 *
 * Legacy UX: after more than 3 seconds of playback the current track restarts
 * (`prevIdx === queueIndex`); only a short press steps back. In shuffle mode it
 * walks the stored order backwards and wraps to the last entry; otherwise it
 * steps to the previous queue index, wrapping to the last track.
 *
 * Returns -1 for an empty queue, or when the stored shuffle order no longer
 * contains the current track (the caller should keep playing rather than jump
 * into an unrelated order).
 */
export function computePrevIndex<T extends { id: number }>(args: {
  queue: readonly T[];
  queueIndex: number;
  currentTime: number;
  playMode: PlayMode;
  shuffledQueue: readonly T[];
}): { prevIdx: number } {
  const { queue, queueIndex, currentTime, playMode, shuffledQueue } = args;

  if (queue.length === 0) return { prevIdx: -1 };

  // Strictly greater than 3s, matching the legacy `currentTime > 3`.
  if (currentTime > 3) return { prevIdx: queueIndex };

  if (playMode === 'shuffle') {
    const shuffled = shuffledQueue.length > 0 ? shuffledQueue : queue;
    const currentId = queue[queueIndex]?.id;
    const currentShuffledIdx = shuffled.findIndex((track) => track.id === currentId);
    if (currentShuffledIdx < 0) return { prevIdx: -1 };

    const prevShuffledIdx =
      currentShuffledIdx > 0 ? currentShuffledIdx - 1 : shuffled.length - 1;
    const prevTrack = shuffled[prevShuffledIdx];
    // Unreachable for a non-empty order; keeps noUncheckedIndexedAccess honest.
    if (prevTrack === undefined) return { prevIdx: -1 };
    return { prevIdx: queue.findIndex((track) => track.id === prevTrack.id) };
  }

  return { prevIdx: queueIndex > 0 ? queueIndex - 1 : queue.length - 1 };
}
