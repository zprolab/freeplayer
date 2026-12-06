// Transport: the single owner of playback + queue + play mode. It combines the
// player machine state with the queue store, so the shell reads one snapshot
// instead of stitching a reducer mirror to two stores. `setMode` is the only
// writer of the mode: it updates the queue and persists `play_mode` through the
// injected settings port (P1-2 cannot come back).
import type { PlayerState, TrackRef } from '@/domain/player/state';
import type { PlayerEvent } from '@/domain/player/machine';
import type { Store } from '@/domain/player/store';
import type { QueueSnapshot, QueueStore, QueueMove } from '@/domain/playback/queue-store';
import type { PlayMode } from '@/domain/playback/queue';

export type WriteSetting = (value: string) => Promise<unknown>;

export interface TransportSnapshot extends PlayerState {
  mode: PlayMode;
  queue: readonly TrackRef[];
  queueIndex: number;
  shuffled: readonly TrackRef[];
}

export class TransportStore {
  private readonly player: Store<PlayerState, PlayerEvent>;
  private readonly queue: QueueStore;
  private readonly writeSetting: WriteSetting;
  private readonly listeners = new Set<() => void>();
  private snapshot: TransportSnapshot;
  private readonly unsubscribePlayer: () => void;
  private readonly unsubscribeQueue: () => void;

  constructor(player: Store<PlayerState, PlayerEvent>, queue: QueueStore, writeSetting: WriteSetting) {
    this.player = player;
    this.queue = queue;
    this.writeSetting = writeSetting;
    this.snapshot = this.build();
    this.unsubscribePlayer = player.subscribe(() => this.refresh());
    this.unsubscribeQueue = queue.subscribe(() => this.refresh());
  }

  private build(): TransportSnapshot {
    const player = this.player.getState();
    const queue: QueueSnapshot = this.queue.snapshot;
    return {
      ...player,
      mode: queue.mode,
      queue: queue.tracks,
      queueIndex: queue.index,
      shuffled: queue.shuffled,
    };
  }

  private refresh(): void {
    this.snapshot = this.build();
    for (const listener of [...this.listeners]) listener();
  }

  getState(): TransportSnapshot {
    return this.snapshot;
  }

  /** Diagnostics/tests: how many subscribers the transport still has. */
  get listenerCount(): number {
    return this.listeners.size;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** The only play-mode writer: queue + persisted setting together. */
  async setMode(mode: PlayMode): Promise<void> {
    this.queue.setMode(mode);
    await this.writeSetting(mode);
  }

  setQueue(tracks: readonly TrackRef[], startIndex = -1): void {
    this.queue.setTracks(tracks, startIndex);
  }

  selectById(trackId: number): void {
    this.queue.selectById(trackId);
  }

  advance(): QueueMove {
    return this.queue.advance();
  }

  previous(position: number): QueueMove {
    return this.queue.previous(position);
  }

  dispose(): void {
    this.unsubscribePlayer();
    this.unsubscribeQueue();
    this.listeners.clear();
  }
}
