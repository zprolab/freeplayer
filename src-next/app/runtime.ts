// App-scoped playback runtime: wires the bridge, engine, controller, store and
// the play queue together. Components read the store through useSyncExternalStore
// and send commands through this object; they never touch the audio element.

import { BridgeClient } from '@next/bridge';
import type { Track } from '@next/contract/models';
import { PlaybackController } from '@next/domain/playback/controller';
import { PlaybackEngine } from '@next/domain/playback/engine';
import { clampTargetDb } from '@next/domain/playback/loudness';
import { computeNextIndex, computePrevIndex, type PlayMode } from '@next/domain/playback/queue';
import { boolToStored } from '@next/features/settings/model';
import { playerReducer, type PlayerEvent } from '@next/domain/player/machine';
import { initialPlayerState, type PlayerState } from '@next/domain/player/state';
import { createStore, type Store } from '@next/domain/player/store';

function parseStoredBool(value: unknown): boolean {
  return value === true || value === '1' || value === 1 || value === 'true';
}

function parseStoredNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export class PlaybackRuntime {
  readonly client: BridgeClient;
  readonly engine: PlaybackEngine;
  readonly store: Store<PlayerState, PlayerEvent>;
  private readonly controller: PlaybackController;
  private readonly unsubscribeEnded: () => void;
  private queue: Track[] = [];
  private index = -1;
  private playMode: PlayMode = 'sequential';
  private lastPersistedVolume = -1;

  constructor(client: BridgeClient) {
    this.client = client;
    // Module-lifetime audio graph: a strict-mode remount must not replace the
    // element that is currently audible. The engine is created once here.
    this.engine = new PlaybackEngine();
    this.store = createStore(playerReducer, initialPlayerState);
    this.controller = new PlaybackController({
      engine: this.engine,
      store: this.store,
      subscribePush: (handlers) => client.subscribe(handlers),
      reportPlaybackState: async (isPlaying) => {
        await client.invoke('sendPlaybackState', isPlaying);
      },
      onNext: () => this.next(),
      onPrevious: () => this.previous(),
      onOutputIssue: (kind, reason) => {
        console.warn(`[playback] audio output ${kind}: ${reason}`);
      },
    });
    // Auto-advance: the queue owns "what is next", not the engine.
    this.unsubscribeEnded = this.engine.subscribe((event) => {
      if (event.type === 'ended') this.next();
    });
  }

  setQueue(tracks: readonly Track[]): void {
    this.queue = [...tracks];
  }

  /** Load persisted volume / dynamic-volume / EQ state once at boot. */
  async applyPersistedSettings(): Promise<void> {
    const [volumeRaw, dynamicRaw, targetRaw] = await Promise.all([
      this.client.invoke('getSetting', 'volume').catch(() => null),
      this.client.invoke('getSetting', 'dynamic_volume').catch(() => null),
      this.client.invoke('getSetting', 'dynamic_volume_target').catch(() => null),
    ]);
    const volume = Math.min(Math.max(parseStoredNumber(volumeRaw, 1), 0), 1);
    this.controller.setVolume(volume);
    this.lastPersistedVolume = volume;
    this.engine.setNormalization({
      enabled: parseStoredBool(dynamicRaw),
      targetDb: parseStoredNumber(targetRaw, -18),
    });

    const eq = await this.client.invoke('getEqState').catch(() => null);
    if (eq !== null && Array.isArray(eq.gains)) this.engine.applyEq(eq.gains, eq.enabled);
  }

  playTrack(track: Track): void {
    this.index = this.queue.findIndex((candidate) => candidate.id === track.id);
    void this.controller.play(track).catch(() => {
      // The store already shows the failure; never leave an unhandled rejection.
    });
  }

  toggle(): void {
    this.controller.toggle();
  }

  next(): void {
    if (this.queue.length === 0) return;
    const { nextIdx } = computeNextIndex({
      queue: this.queue,
      queueIndex: this.index,
      playMode: this.playMode,
      shuffledQueue: [],
    });
    if (nextIdx < 0) return;
    const track = this.queue[nextIdx];
    if (track !== undefined) this.playTrack(track);
  }

  previous(): void {
    if (this.queue.length === 0) return;
    const { prevIdx } = computePrevIndex({
      queue: this.queue,
      queueIndex: this.index,
      currentTime: this.engine.currentTime,
      playMode: this.playMode,
      shuffledQueue: [],
    });
    if (prevIdx < 0) return;
    if (prevIdx === this.index) {
      // >3s into the current track: restart it.
      this.engine.seek(0);
      this.controller.resume();
      return;
    }
    const track = this.queue[prevIdx];
    if (track !== undefined) this.playTrack(track);
  }

  seek(position: number): void {
    this.controller.seek(position);
  }

  setVolume(volume: number): void {
    this.controller.setVolume(volume);
    if (Math.abs(volume - this.lastPersistedVolume) < 0.01) return;
    this.lastPersistedVolume = volume;
    void this.client.invoke('setSetting', { key: 'volume', value: String(volume) }).catch(() => {
      // A failed persistence must not break playback; the in-memory value wins.
    });
  }

  setMuted(muted: boolean): void {
    this.controller.setMuted(muted);
  }

  // ── settings (Phase 2) ──

  getDynamicVolume(): { enabled: boolean; targetDb: number } {
    return this.engine.normalizationSettings;
  }

  setDynamicVolume(enabled: boolean): void {
    const { targetDb } = this.engine.normalizationSettings;
    this.engine.setNormalization({ enabled, targetDb });
    void this.client
      .invoke('setSetting', { key: 'dynamic_volume', value: boolToStored(enabled) })
      .catch(() => {});
  }

  setDynamicVolumeTarget(targetDb: number): void {
    const { enabled } = this.engine.normalizationSettings;
    const target = clampTargetDb(targetDb);
    this.engine.setNormalization({ enabled, targetDb: target });
    this.engine.refreshGain();
    void this.client
      .invoke('setSetting', { key: 'dynamic_volume_target', value: String(target) })
      .catch(() => {});
  }

  async getDiagnostics(): Promise<{ enabled: boolean; path: string | null }> {
    const [enabledRaw, path] = await Promise.all([
      this.client.invoke('getSetting', 'diagnostics_enabled').catch(() => null),
      this.client.invoke('getDiagnosticsPath').catch(() => null),
    ]);
    return { enabled: parseStoredBool(enabledRaw), path: typeof path === 'string' ? path : null };
  }

  async setDiagnosticsEnabled(enabled: boolean): Promise<void> {
    await this.client.invoke('setDiagnosticsEnabled', enabled);
    await this.client.invoke('setSetting', { key: 'diagnostics_enabled', value: boolToStored(enabled) }).catch(() => {});
  }

  async clearDiagnostics(): Promise<void> {
    await this.client.invoke('clearDiagnostics');
  }

  async openPluginsDir(): Promise<void> {
    await this.client.invoke('openPluginsDir');
  }

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  getState = (): PlayerState => this.store.getState();

  dispose(): void {
    this.unsubscribeEnded();
    this.controller.dispose();
  }
}
