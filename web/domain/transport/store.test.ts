import { describe, expect, it, vi } from 'vitest';

import { initialPlayerState } from '@web/domain/player/state';
import { playerReducer } from '@web/domain/player/machine';
import { createStore } from '@web/domain/player/store';
import { QueueStore } from '@web/domain/playback/queue-store';
import { TransportStore } from '@web/domain/transport/store';
import { makeTrack } from '@web/domain/playback/test-doubles';

function setup() {
  const player = createStore(playerReducer, initialPlayerState);
  const queue = new QueueStore();
  const write = vi.fn(async () => true);
  const transport = new TransportStore(player, queue, write);
  return { player, queue, write, transport };
}

describe('TransportStore', () => {
  it('exposes one snapshot of player + queue + mode', () => {
    const { player, queue, transport } = setup();
    const track = makeTrack({ id: 1 });
    queue.setTracks([track], 0);
    player.dispatch({ type: 'play/requested', track });

    const snapshot = transport.getState();
    expect(snapshot.status).toBe('loading');
    expect(snapshot.track?.id).toBe(1);
    expect(snapshot.queue).toHaveLength(1);
    expect(snapshot.queueIndex).toBe(0);
    expect(snapshot.mode).toBe('sequential');
    // Same object until something changes: useSyncExternalStore needs this.
    expect(transport.getState()).toBe(snapshot);
  });

  it('setMode is the single writer: queue + persisted setting together', async () => {
    const { queue, write, transport } = setup();
    await transport.setMode('shuffle');
    expect(queue.playMode).toBe('shuffle');
    expect(transport.getState().mode).toBe('shuffle');
    expect(write).toHaveBeenCalledWith('shuffle');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('notifies once per player or queue change and stops after dispose', () => {
    const { player, queue, transport } = setup();
    let notified = 0;
    transport.subscribe(() => (notified += 1));
    queue.setTracks([makeTrack({ id: 1 })]);
    player.dispatch({ type: 'playback/reset' });
    expect(notified).toBe(2);
    transport.dispose();
    queue.setMode('shuffle');
    expect(notified).toBe(2);
  });
});
