// In-memory bridge used by unit tests and by `pnpm dev:next` outside a shell.
// It implements the same callable surface as the shim (method functions plus
// _invoke) so the real BridgeClient is exercised unchanged.

import type { EqState, MediaAction, Playlist, SettingValue, SetupState, StatsSummary, Track } from '@web/contract/models';
import type { BridgeGlobal } from './global';
import { validateBridgeReply } from './test-host';

export interface FakeBridgeSeed {
  tracks?: Track[];
  playlists?: Playlist[];
  setup?: SetupState;
  settings?: Record<string, SettingValue>;
  scanFiles?: string[];
  eq?: EqState;
  stats?: Partial<StatsSummary>;
  playlistTracks?: Record<number, number[]>;
}

export class FakeBridge {
  readonly api: BridgeGlobal;
  readonly settings: Map<string, SettingValue>;
  readonly scanFiles: string[];
  eq: EqState | null;
  private tracks: Track[];
  private playlists: Playlist[];
  private readonly playlistTrackIds = new Map<number, number[]>();
  private readonly setup: SetupState;
  private readonly stats: Partial<StatsSummary>;
  private mediaKey: ((action: string) => void) | null = null;
  private playbackControl: ((event: { action?: string }) => void) | null = null;
  private eqChange: ((state: EqState | null) => void) | null = null;

  constructor(seed: FakeBridgeSeed = {}) {
    this.tracks = [...(seed.tracks ?? [])];
    this.playlists = [...(seed.playlists ?? [])];
    this.scanFiles = [...(seed.scanFiles ?? [])];
    this.setup = seed.setup ?? { setup: false, libraryDir: null };
    this.settings = new Map(Object.entries(seed.settings ?? {}));
    this.eq = seed.eq ?? null;
    this.stats = seed.stats ?? {};
    for (const playlist of this.playlists) {
      this.playlistTrackIds.set(playlist.id, [...(seed.playlistTracks?.[playlist.id] ?? [])]);
    }

    const overrides: Record<string, unknown> = {};
    this.api = new Proxy(overrides as BridgeGlobal, {
      set: (target, property: string | symbol, value: unknown) => {
        if (typeof property === 'string') target[property] = value as never;
        return true;
      },
      get: (target, property: string | symbol) => {
        if (property === '_invoke') return (method: string, ...args: unknown[]) => this.invoke(method, args);
        // A test may replace a method implementation (`fake.api.getTracks = …`).
        if (typeof property === 'string' && property in target) {
          return (target as Record<string, unknown>)[property];
        }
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

  get allTracks(): readonly Track[] {
    return this.tracks;
  }

  get allPlaylists(): readonly Playlist[] {
    return this.playlists;
  }

  removeTrack(id: number): void {
    this.tracks = this.tracks.filter((track) => track.id !== id);
    for (const [playlistId, ids] of this.playlistTrackIds) {
      this.playlistTrackIds.set(playlistId, ids.filter((trackId) => trackId !== id));
    }
  }

  updateTrack(id: number, fields: Partial<Track>): void {
    this.tracks = this.tracks.map((track) => (track.id === id ? { ...track, ...fields } : track));
  }

  emitMediaKey(action: MediaAction): void {
    this.mediaKey?.(action);
  }

  emitPlaybackControl(action: MediaAction): void {
    this.playbackControl?.({ action });
  }

  emitEqChange(state: EqState | null): void {
    this.eq = state;
    this.eqChange?.(state);
  }

  private async invoke(method: string, args: unknown[]): Promise<unknown> {
    const reply = await this.dispatch(method, args);
    validateBridgeReply(method, reply);
    return reply;
  }

  private async dispatch(method: string, args: unknown[]): Promise<unknown> {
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
      case 'deleteTrack': {
        this.removeTrack(Number(args[0]));
        return true;
      }
      case 'updateTrack': {
        const patch = args[0] as { id?: number } & Partial<Track>;
        if (typeof patch.id !== 'number') throw new Error('updateTrack: missing id');
        this.updateTrack(patch.id, patch);
        return true;
      }
      case 'getPlaylists':
        return this.playlists;
      case 'createPlaylist': {
        const payload = args[0] as { name?: string; description?: string | null } | undefined;
        const id = this.playlists.reduce((max, playlist) => Math.max(max, playlist.id), 0) + 1;
        this.playlists.push({
          id,
          name: payload?.name ?? '',
          description: payload?.description ?? null,
          created_at: '',
          updated_at: '',
        });
        this.playlistTrackIds.set(id, []);
        return id;
      }
      case 'renamePlaylist': {
        const payload = args[0] as { id?: number; name?: string };
        const playlist = this.playlists.find((entry) => entry.id === payload.id);
        if (playlist !== undefined && typeof payload.name === 'string') playlist.name = payload.name;
        return true;
      }
      case 'deletePlaylist': {
        const id = Number(args[0]);
        this.playlists = this.playlists.filter((playlist) => playlist.id !== id);
        this.playlistTrackIds.delete(id);
        return true;
      }
      case 'addTracksToPlaylist': {
        const payload = args[0] as { playlistId: number; trackIds: number[] };
        const ids = this.playlistTrackIds.get(payload.playlistId) ?? [];
        for (const id of payload.trackIds) if (!ids.includes(id)) ids.push(id);
        this.playlistTrackIds.set(payload.playlistId, ids);
        return true;
      }
      case 'setPlaylistTracks': {
        const payload = args[0] as { playlistId: number; trackIds: number[] };
        this.playlistTrackIds.set(payload.playlistId, [...payload.trackIds]);
        return true;
      }
      case 'removeFromPlaylist': {
        const payload = args[0] as { playlistId: number; trackId: number };
        const ids = this.playlistTrackIds.get(payload.playlistId) ?? [];
        this.playlistTrackIds.set(payload.playlistId, ids.filter((id) => id !== payload.trackId));
        return true;
      }
      case 'getPlaylistTracks': {
        const ids = this.playlistTrackIds.get(Number(args[0])) ?? [];
        return ids
          .map((id) => this.tracks.find((track) => track.id === id))
          .filter((track): track is Track => track !== undefined);
      }
      case 'getStats':
        return {
          totalTracks: this.tracks.length,
          totalDuration: this.tracks.reduce((sum, track) => sum + (Number(track.duration) || 0), 0),
          totalPlays: 0,
          uniqueTracks: 0,
          uniqueTracksPlayed: 0,
          totalTime: 0,
          topTracks: [],
          topArtists: [],
          dailyStats: [],
          ...this.stats,
        };
      case 'queryStats':
        return {};
      case 'getPlayHistory':
        return [];
      case 'scanDirectory':
        return { files: [...this.scanFiles], truncated: false };
      case 'importFiles': {
        const payload = args[0] as { files?: string[] } | undefined;
        return { imported: payload?.files?.length ?? 0, skipped: 0, errors: [], error: null };
      }
      case 'getEqState':
        return this.eq;
      case 'setEq': {
        const payload = args[0] as EqState | undefined;
        if (payload === undefined) throw new Error('setEq: missing payload');
        this.eq = { enabled: payload.enabled === true, gains: [...payload.gains], preset: payload.preset ?? null };
        return true;
      }
      case 'playStart':
        return 1;
      case 'playEnd':
        return true;
      case 'sendPlaybackState':
        return true;
      case 'getCover':
        return null;
      case 'loudnessStatus':
        return { total: 0, measured: 0, pending: 0, failed: 0 };
      case 'getLoginItemSettings':
        return { openAtLogin: false };
      case 'listPlugins':
        return [];
      case 'readPluginFile':
        return null;
      case 'getDiagnosticsPath':
        return null;
      case 'setDiagnosticsEnabled':
      case 'clearDiagnostics':
      case 'openPluginsDir':
      case 'finishOnboarding':
      case 'selectLibraryDir':
      case 'resetDatabase':
        return true;
      default:
        throw new Error(`fake bridge: method not implemented: ${method}`);
    }
  }
}
