import { describe, expect, it } from 'vitest';

import { QueueStore } from '@web/domain/playback/queue-store';
import type { TrackRef } from '@web/domain/player/state';

const tracks: TrackRef[] = [1, 2, 3].map((id) => ({
  id,
  title: `T${id}`,
  artist: 'A',
  album: 'B',
  duration: 10,
  file_path: `/f/${id}`,
}));

describe('QueueStore', () => {
  it('selects tracks and reports the current one', () => {
    const queue = new QueueStore();
    queue.setTracks(tracks, 1);
    expect(queue.current?.id).toBe(2);
    expect(queue.select(2)?.id).toBe(3);
    expect(queue.select(99)).toBeNull();
    expect(queue.selectById(1)?.id).toBe(1);
    expect(queue.selectById(42)).toBeNull();
  });

  it('advances sequentially with a wrap to the head', () => {
    const queue = new QueueStore();
    queue.setTracks(tracks, 2);
    expect(queue.advance()).toMatchObject({ kind: 'play', track: { id: 1 }, index: 0 });
    expect(queue.advance()).toMatchObject({ kind: 'play', track: { id: 2 } });
  });

  it('restarts on repeat-one instead of advancing', () => {
    const queue = new QueueStore();
    queue.setTracks(tracks, 0);
    queue.setMode('repeat-one');
    expect(queue.advance()).toEqual({ kind: 'restart' });
    expect(queue.previous(100)).toEqual({ kind: 'restart' });
  });

  it('seeds a shuffle order with the current track first and covers every track once', () => {
    const queue = new QueueStore();
    queue.setTracks(tracks, 1);
    queue.setMode('shuffle');
    const order = [queue.current?.id];
    for (let step = 0; step < 2; step += 1) {
      const move = queue.advance();
      if (move.kind === 'play') order.push(move.track.id);
    }
    expect(new Set(order)).toEqual(new Set([1, 2, 3]));
    expect(order).toHaveLength(3);
  });

  it('restarts the current track when more than 3s in, otherwise goes back', () => {
    const queue = new QueueStore();
    queue.setTracks(tracks, 1);
    expect(queue.previous(5)).toEqual({ kind: 'restart' });
    expect(queue.previous(1)).toMatchObject({ kind: 'play', track: { id: 1 } });
  });

  it('returns none for an empty queue', () => {
    const queue = new QueueStore();
    expect(queue.advance()).toEqual({ kind: 'none' });
    expect(queue.previous(0)).toEqual({ kind: 'none' });
  });

  it('notifies subscribers on navigation and mode changes', () => {
    const queue = new QueueStore();
    let notified = 0;
    queue.subscribe(() => (notified += 1));
    queue.setTracks(tracks, 0);
    queue.advance();
    queue.setMode('shuffle');
    expect(notified).toBe(3);
  });

  it('load() opens the requested track and pins it first in a shuffle pass', () => {
    const queue = new QueueStore();
    queue.load(tracks, 3, 'shuffle');
    expect(queue.current?.id).toBe(3);
    expect(queue.snapshot.shuffled[0]?.id).toBe(3);
    // One pass covers the whole queue exactly once, starting from the opener.
    const seen = [queue.current?.id];
    for (let step = 0; step < 2; step += 1) {
      const move = queue.advance();
      if (move.kind === 'play') seen.push(move.track.id);
    }
    expect(new Set(seen)).toEqual(new Set([1, 2, 3]));
  });

  it('load() in sequential mode starts on the requested track', () => {
    const queue = new QueueStore();
    queue.load(tracks, 1, 'sequential');
    expect(queue.current?.id).toBe(1);
    expect(queue.advance()).toMatchObject({ kind: 'play', track: { id: 2 }, index: 1 });
    expect(queue.snapshot.shuffled).toEqual([]);
  });
});
