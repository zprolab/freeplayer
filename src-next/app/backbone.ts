// Backbone facade: the only surface a UI layer needs. It owns the bridge-backed
// stores, the player engine/controller and the queue, and exposes typed
// queries/commands/subscriptions. No React, no DOM.
//
// UI rule: components import this facade (or receive it as a prop) and never
// touch `window.freeplayer`, `bridge/*` or `domain/*` directly.

import { BridgeClient, type BridgeEventHandlers } from '@next/bridge';
import { parsePlatform, parseSetupState } from '@next/contract/guards';
import type { Playlist, PlatformId, SetupState, Track } from '@next/contract/models';
import { EqStore } from '@next/domain/eq/store';
import { ImportService } from '@next/domain/import/service';
import { LibraryStore } from '@next/domain/library/store';
import { PlaylistStore } from '@next/domain/playlists/store';
import { PlaybackController } from '@next/domain/playback/controller';
import { PlaybackEngine } from '@next/domain/playback/engine';
import { QueueStore, type QueueMove } from '@next/domain/playback/queue-store';
import type { PlayMode } from '@next/domain/playback/queue';
import { DEFAULT_TARGET_DB, parseTargetDb } from '@next/domain/playback/loudness';
import { playerReducer, type PlayerEvent } from '@next/domain/player/machine';
import { initialPlayerState, type PlayerState, type TrackRef } from '@next/domain/player/state';
import { createStore, type Store } from '@next/domain/player/store';
import { SETTING_KEYS } from '@next/domain/settings/model';
import { SettingsStore } from '@next/domain/settings/store';
import { StatsService } from '@next/domain/stats/service';

export interface BackboneOptions {
  client: BridgeClient;
  /** Injectable for tests; production uses the default Web Audio engine. */
  engine?: PlaybackEngine;
}

export interface BackboneSnapshot {
  platform: PlatformId;
  setup: SetupState;
  tracks: readonly Track[];
  playlists: readonly Playlist[];
}

function toTrackRef(track: Track): TrackRef {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    file_path: track.file_path,
    cover_path: track.cover_path,
  };
}

export class Backbone {
  readonly client: BridgeClient;
  readonly engine: PlaybackEngine;
  readonly player: Store<PlayerState, PlayerEvent>;
  readonly queue = new QueueStore();
  readonly settings: SettingsStore;
  readonly library: LibraryStore;
  readonly playlists: PlaylistStore;
  readonly imports: ImportService;
  readonly stats: StatsService;
  readonly eq: EqStore;

  private readonly controller: PlaybackController;
  private readonly pushHandlers: BridgeEventHandlers;
  private readonly unsubscribePush: () => void;
  private readonly unsubscribeEnded: () => void;
  private readonly unsubscribeEq: () => void;
  private disposed = false;

  constructor(options: BackboneOptions) {
    this.client = options.client;
    this.engine = options.engine ?? new PlaybackEngine();
    this.player = createStore(playerReducer, initialPlayerState);
    this.settings = new SettingsStore(this.client);
    this.library = new LibraryStore(this.client);
    this.playlists = new PlaylistStore(this.client);
    this.imports = new ImportService(this.client);
    this.stats = new StatsService(this.client);
    this.eq = new EqStore(this.client);

    // One push subscription for every channel: the controller registers the
    // media-key/tray handlers through the hub, this object owns the EQ handler.
    this.pushHandlers = {
      onEqChange: (state) => this.eq.applyPush(state),
    };
    this.controller = new PlaybackController({
      engine: this.engine,
      store: this.player,
      subscribePush: (handlers) => {
        Object.assign(this.pushHandlers, handlers);
        return () => {};
      },
      reportPlaybackState: async (isPlaying) => {
        await this.client.invoke('sendPlaybackState', isPlaying);
      },
      onNext: () => this.next(),
      onPrevious: () => this.previous(),
      onOutputIssue: (kind, reason) => {
        console.warn(`[backbone] audio output ${kind}: ${reason}`);
      },
    });
    this.unsubscribePush = this.client.subscribe(this.pushHandlers);
    this.unsubscribeEq = this.eq.subscribe(() => {
      const snapshot = this.eq.snapshot;
      this.engine.applyEq(snapshot.gains, snapshot.enabled);
    });
    // Auto-advance lives in the backbone: the queue owns "what is next".
    this.unsubscribeEnded = this.engine.subscribe((event) => {
      if (event.type === 'ended') this.next();
    });
  }

  async start(): Promise<BackboneSnapshot> {
    const [platform, setup] = await Promise.all([
      this.client.invoke('getPlatform').then((value) => parsePlatform(value, 'getPlatform')),
      this.client.invoke('isSetup').then((value) => parseSetupState(value, 'isSetup')),
    ]);
    await Promise.all([
      this.settings.load(),
      this.library.load(),
      this.playlists.load(),
      this.eq.load(),
    ]);
    this.applyPersistedSettings();
    this.queue.setTracks(this.library.all.map(toTrackRef));
    return { platform, setup, tracks: this.library.all, playlists: this.playlists.all };
  }

  // ── playback commands ──

  playTrack(track: Track): void {
    this.queue.selectById(track.id);
    void this.controller.play(track).catch(() => {
      // The player store already carries the failure; no unhandled rejection.
    });
  }

  playAt(index: number): void {
    this.queue.setTracks(this.library.all.map(toTrackRef), index);
    const track = this.library.all[index];
    if (track !== undefined) this.playTrack(track);
  }

  toggle(): void {
    this.controller.toggle();
  }

  pause(): void {
    this.controller.pause();
  }

  resume(): void {
    this.controller.resume();
  }

  seek(position: number): void {
    this.controller.seek(position);
  }

  setVolume(volume: number): void {
    this.controller.setVolume(volume);
    void this.settings.set(SETTING_KEYS.volume, volume).catch(() => {});
  }

  setMuted(muted: boolean): void {
    this.controller.setMuted(muted);
  }

  next(): void {
    this.applyMove(this.queue.advance());
  }

  previous(): void {
    this.applyMove(this.queue.previous(this.engine.currentTime));
  }

  setPlayMode(mode: PlayMode): void {
    this.queue.setMode(mode);
    void this.settings.set(SETTING_KEYS.playMode, mode).catch(() => {});
  }

  // ── settings / eq commands ──

  getDynamicVolume(): { enabled: boolean; targetDb: number } {
    return this.engine.normalizationSettings;
  }

  setDynamicVolume(enabled: boolean): void {
    const { targetDb } = this.engine.normalizationSettings;
    this.engine.setNormalization({ enabled, targetDb });
    void this.settings.setBool(SETTING_KEYS.dynamicVolume, enabled).catch(() => {});
  }

  setDynamicVolumeTarget(targetDb: number): void {
    const { enabled } = this.engine.normalizationSettings;
    const target = parseTargetDb(targetDb);
    this.engine.setNormalization({ enabled, targetDb: target });
    this.engine.refreshGain();
    void this.settings.set(SETTING_KEYS.dynamicVolumeTarget, target).catch(() => {});
  }

  async applyEq(gains: readonly number[], enabled: boolean, preset: string | null = null): Promise<void> {
    await this.eq.set(gains, enabled, preset);
  }

  // ── lifecycle ──

  async closeSession(): Promise<void> {
    await this.engine.closeSessionOnUnmount();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEnded();
    this.unsubscribeEq();
    this.unsubscribePush();
    this.controller.dispose();
  }

  private applyMove(move: QueueMove): void {
    if (move.kind === 'play') {
      const track = this.library.find(move.track.id);
      if (track !== null) this.playTrack(track);
      return;
    }
    if (move.kind === 'restart') {
      this.engine.seek(0);
      this.controller.resume();
    }
  }

  private applyPersistedSettings(): void {
    const volume = this.settings.getNumber(SETTING_KEYS.volume, 0.8);
    this.engine.setVolume(volume);
    this.player.dispatch({ type: 'volume/changed', volume });

    const enabled = this.settings.getBool(SETTING_KEYS.dynamicVolume);
    const targetDb = parseTargetDb(this.settings.get(SETTING_KEYS.dynamicVolumeTarget) ?? DEFAULT_TARGET_DB);
    this.engine.setNormalization({ enabled, targetDb });

    const playMode = this.settings.getString(SETTING_KEYS.playMode);
    this.queue.setMode(playMode === 'shuffle' || playMode === 'repeat-one' ? playMode : 'sequential');
  }
}
