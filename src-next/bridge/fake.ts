// In-memory bridge used by unit tests and by `pnpm dev:next` outside a shell.
// It implements the same callable surface as the shim (method functions plus
// _invoke) so the real BridgeClient is exercised unchanged.

import type { EqState, MediaAction, SettingValue, SetupState, Track } from '@next/contract/models';
import type { BridgeGlobal } from './global';

export interface FakeBridgeSeed {
  tracks?: Track[];
  setup?: SetupState;
  settings?: Record<string, SettingValue>;
}

export class FakeBridge {
  readonly api: BridgeGlobal;
  readonly settings: Map<string, SettingValue>;
  private readonly tracks: Track[];
  private readonly setup: SetupState;
  private mediaKey: ((action: string) => void) | null = null;
  private playbackControl: ((event: { action?: string }) => void) | null = null;
  private eqChange: ((state: EqState | null) => void) | null = null;

  constructor(seed: FakeBridgeSeed = {}) {
    this.tracks = seed.tracks ?? [];
    this.setup = seed.setup ?? { setup: false, libraryDir: null };
    this.settings = new Map(Object.entries(seed.settings ?? {}));

    this.api = new Proxy({} as BridgeGlobal, {
      get: (_target, property: string | symbol) => {
        if (property === '_invoke') return (method: string, ...args: unknown[]) => this.invoke(method, args);
        if (property === 'onMediaKey') {
          return (callback: ((action: string) => void) | null | undefined) => {
            this.mediaKey = typeof callback === 'function' ? callback : null;
          };
        }
        if (property === 'onPlaybackControl') {
          return (callback: ((event: { action?: string }) => void) | null | undefined) => {
            this.playbackControl = typeof callback === 'function' ? callback : null;
          };
        }
        if (property === 'onEqChange') {
          return (callback: ((state: EqState | null) => void) | null | undefined) => {
            this.eqChange = typeof callback === 'function' ? callback : null;
          };
        }
        return (...args: unknown[]) => this.invoke(String(property), args);
      },
    });
  }

  emitMediaKey(action: MediaAction): void {
    this.mediaKey?.(action);
  }

  emitPlaybackControl(action: MediaAction): void {
    this.playbackControl?.({ action });
  }

  emitEqChange(state: EqState | null): void {
    this.eqChange?.(state);
  }

  private async invoke(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case 'getPlatform':
        return 'devhost';
      case 'isSetup':
        return this.setup;
      case 'getSetting':
        return this.settings.get(String(args[0])) ?? null;
      case 'setSetting': {
        const payload = args[0] as { key?: string; value?: string } | undefined;
        if (payload?.key === undefined) throw new Error('setSetting: missing key');
        this.settings.set(payload.key, payload.value ?? '');
        return true;
      }
      case 'getTracks':
        return this.tracks;
      case 'getTrack':
        return this.tracks.find((track) => track.id === Number(args[0])) ?? null;
      case 'getTrackCount':
        return this.tracks.length;
      case 'getTotalDuration':
        return this.tracks.reduce((sum, track) => sum + track.duration, 0);
      case 'getPlaylists':
        return [];
      case 'getPlaylistTracks':
        return [];
      case 'listPlugins':
        return [];
      default:
        throw new Error(`fake bridge: method not implemented: ${method}`);
    }
  }
}
