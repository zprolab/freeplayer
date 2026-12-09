// Queue state and navigation. Owns "what plays next"; the controller/engine only
// play the track it is handed. Pure (no bridge, no React) so repeat/shuffle
// semantics are exactly testable.

import type { TrackRef } from '@web/domain/player/state';
import { buildShuffleOrder, computeNextIndex, computePrevIndex, type PlayMode } from './queue';

export interface QueueSnapshot {
  tracks: readonly TrackRef[];
  index: number;
  mode: PlayMode;
  shuffled: readonly TrackRef[];
}

export type QueueMove =
  | { kind: 'play'; track: TrackRef; index: number }
  | { kind: 'restart' }
  | { kind: 'none' };

export class QueueStore {
  private tracks: TrackRef[] = [];
  private index = -1;
  private mode: PlayMode = 'sequential';
  private shuffled: TrackRef[] = [];
  private readonly listeners = new Set<() => void>();

  get snapshot(): QueueSnapshot {
    return { tracks: this.tracks, index: this.index, mode: this.mode, shuffled: this.shuffled };
  }

  get current(): TrackRef | null {
    return this.tracks[this.index] ?? null;
  }

  get playMode(): PlayMode {
    return this.mode;
  }

  setTracks(tracks: readonly TrackRef[], startIndex = -1): void {
    this.tracks = [...tracks];
    this.index = startIndex >= 0 && startIndex < tracks.length ? startIndex : -1;
    this.shuffled = this.mode === 'shuffle' ? buildShuffleOrder(this.tracks, this.current?.id ?? -1) : [];
    this.emit();
  }

  /**
   * Replace the queue and start on `startId` in one step. Seeding the shuffle
   * order only after `index` points at the opened track pins that track first
   * in the pass; setting mode and tracks separately rebuilt the order while the
   * queue had no current track, so a fresh play in shuffle mode re-rolled it and
   * the track the user picked could come back later in the same pass.
   */
  load(tracks: readonly TrackRef[], startId: number, mode: PlayMode): void {
    this.mode = mode;
    this.tracks = [...tracks];
    this.index = this.tracks.findIndex((track) => track.id === startId);
    this.shuffled = mode === 'shuffle' ? buildShuffleOrder(this.tracks, this.current?.id ?? -1) : [];
    this.emit();
  }

  select(index: number): TrackRef | null {
    if (index < 0 || index >= this.tracks.length) return null;
    this.index = index;
    this.emit();
    return this.tracks[index] ?? null;
  }

  selectById(id: number): TrackRef | null {
    const index = this.tracks.findIndex((track) => track.id === id);
    return index < 0 ? null : this.select(index);
  }

  setMode(mode: PlayMode): void {
    this.mode = mode;
    // Seed the shuffle order with the current track first so one pass covers
    // the whole queue exactly once (legacy semantics, kept).
    this.shuffled = mode === 'shuffle' ? buildShuffleOrder(this.tracks, this.current?.id ?? -1) : [];
    this.emit();
  }

  advance(): QueueMove {
    if (this.tracks.length === 0) return { kind: 'none' };
    if (this.mode === 'repeat-one' && this.current !== null) return { kind: 'restart' };
    const { nextIdx } = computeNextIndex({
      queue: this.tracks,
      queueIndex: this.index,
      playMode: this.mode,
      shuffledQueue: this.shuffled,
    });
    if (nextIdx < 0 || nextIdx >= this.tracks.length) return { kind: 'none' };
    this.index = nextIdx;
    const track = this.tracks[nextIdx];
    this.emit();
    return track === undefined ? { kind: 'none' } : { kind: 'play', track, index: nextIdx };
  }

  previous(currentTime: number): QueueMove {
    if (this.tracks.length === 0) return { kind: 'none' };
    const { prevIdx } = computePrevIndex({
      queue: this.tracks,
      queueIndex: this.index,
      currentTime,
      playMode: this.mode === 'repeat-one' ? 'sequential' : this.mode,
      shuffledQueue: this.shuffled,
    });
    if (prevIdx < 0 || prevIdx >= this.tracks.length) return { kind: 'none' };
    if (prevIdx === this.index) return { kind: 'restart' };
    this.index = prevIdx;
    const track = this.tracks[prevIdx];
    this.emit();
    return track === undefined ? { kind: 'none' } : { kind: 'play', track, index: prevIdx };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
