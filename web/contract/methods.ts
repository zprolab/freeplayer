// The bridge surface: 57 request/response methods plus 3 push-channel
// registrations (onMediaKey / onPlaybackControl / onEqChange). Keep this list
// byte-identical to core/bridge/fp-shim.js — contract/parity.test.ts fails if
// they drift.
//
// Types are intentionally exact for the methods the app actually calls and
// `unknown` for payloads whose shape is still owned by C++; runtime guards live
// in ./guards.ts, because a TypeScript type is a declaration, not a promise
// about what native sends.

import type {
  EqState,
  ImportRequest,
  LoginItemSettings,
  PlayEndInput,
  PlaylistId,
  PluginManifest,
  QueryStatsInput,
  SettingWrite,
  StatsMetric,
  TrackId,
  TrackUpdate,
} from './models';
import type { GeneratedMethodResults } from './generated/results';

export const RPC_METHODS = [
  'importDialog',
  'scanDirectory',
  'importFiles',
  'getTracks',
  'getTrack',
  'updateTrack',
  'deleteTrack',
  'getTrackCount',
  'getTotalDuration',
  'httpGetJson',
  'httpGetBase64',
  'playStart',
  'playEnd',
  'getPlayHistory',
  'getStats',
  'queryStats',
  'loudnessStatus',
  'analyzeLoudness',
  'getCover',
  'getSetting',
  'setSetting',
  'getPlatform',
  'isSetup',
  'selectLibraryDir',
  'resetDatabase',
  'createPlaylist',
  'getPlaylists',
  'addToPlaylist',
  'addTracksToPlaylist',
  'setPlaylistTracks',
  'getPlaylistTracks',
  'removeFromPlaylist',
  'deletePlaylist',
  'renamePlaylist',
  'getLrc',
  'setLrc',
  'uploadLrc',
  'removeLrc',
  'saveLrcContent',
  'saveCover',
  'resetTrackFromFile',
  'sendPlaybackState',
  'getLoginItemSettings',
  'setLoginItemSettings',
  'openEq',
  'getEqState',
  'setEq',
  'setAppearance',
  'setDiagnosticsEnabled',
  'getDiagnosticsPath',
  'clearDiagnostics',
  'logDiagnostic',
  'finishOnboarding',
  'listPlugins',
  'readPluginFile',
  'openPluginsDir',
  'uninstallPlugin',
] as const;

export type BridgeMethod = (typeof RPC_METHODS)[number];

/** Argument tuples, in call order. `unknown[]` entries are payloads whose
 *  exact shape is still C++-owned; the runtime guard validates at the boundary. */
export interface MethodArgs {
  importDialog: [];
  scanDirectory: [dirPath: string];
  importFiles: [data: ImportRequest];
  getTracks: [params?: { search?: string; sort?: string; [key: string]: unknown }];
  getTrack: [id: TrackId];
  updateTrack: [data: TrackUpdate & Record<string, unknown>];
  deleteTrack: [id: TrackId];
  getTrackCount: [];
  getTotalDuration: [];
  httpGetJson: [url: string];
  httpGetBase64: [url: string];
  playStart: [trackId: TrackId];
  playEnd: [data: PlayEndInput];
  getPlayHistory: [limit?: number];
  getStats: [metric?: StatsMetric];
  queryStats: [params: QueryStatsInput];
  loudnessStatus: [];
  analyzeLoudness: [options?: Record<string, unknown>];
  getCover: [coverPath: string];
  getSetting: [key: string];
  setSetting: [data: SettingWrite];
  getPlatform: [];
  isSetup: [];
  selectLibraryDir: [];
  resetDatabase: [];
  createPlaylist: [data: { name: string; description?: string | null }];
  getPlaylists: [];
  addToPlaylist: [data: { playlistId: PlaylistId; trackId: TrackId }];
  addTracksToPlaylist: [data: { playlistId: PlaylistId; trackIds: TrackId[] }];
  setPlaylistTracks: [data: { playlistId: PlaylistId; trackIds: TrackId[] }];
  getPlaylistTracks: [playlistId: PlaylistId];
  removeFromPlaylist: [data: { playlistId: PlaylistId; trackId: TrackId }];
  deletePlaylist: [playlistId: PlaylistId];
  renamePlaylist: [data: { id: PlaylistId; name: string }];
  getLrc: [trackId: TrackId];
  setLrc: [data: Record<string, unknown>];
  uploadLrc: [trackId: TrackId];
  removeLrc: [trackId: TrackId];
  saveLrcContent: [trackId: TrackId, content: string];
  saveCover: [trackId: TrackId, base64: string];
  resetTrackFromFile: [trackId: TrackId];
  sendPlaybackState: [isPlaying: boolean];
  getLoginItemSettings: [];
  setLoginItemSettings: [data: Partial<LoginItemSettings>];
  openEq: [];
  getEqState: [];
  setEq: [data: Partial<EqState>];
  setAppearance: [dark: boolean];
  setDiagnosticsEnabled: [enabled: boolean];
  getDiagnosticsPath: [];
  clearDiagnostics: [];
  logDiagnostic: [pluginId: string, level: string, message: string];
  finishOnboarding: [];
  listPlugins: [];
  readPluginFile: [id: string, rel: string];
  openPluginsDir: [];
  uninstallPlugin: [id: string];
}

/** Return types for the methods the clean-room app consumes. Anything not
 *  listed here is `unknown` and must pass a guard before use. */
export interface MethodResults {
  importDialog: string[] | null;
  scanDirectory: GeneratedMethodResults['scanDirectory'];
  importFiles: GeneratedMethodResults['importFiles'];
  getTracks: GeneratedMethodResults['getTracks'];
  getTrack: GeneratedMethodResults['getTrack'];
  updateTrack: boolean;
  deleteTrack: boolean;
  getTrackCount: GeneratedMethodResults['getTrackCount'];
  getTotalDuration: GeneratedMethodResults['getTotalDuration'];
  httpGetJson: unknown;
  httpGetBase64: string | null;
  playStart: number | boolean;
  playEnd: boolean;
  getPlayHistory: GeneratedMethodResults['getPlayHistory'];
  getStats: GeneratedMethodResults['getStats'];
  queryStats: unknown;
  loudnessStatus: GeneratedMethodResults['loudnessStatus'];
  analyzeLoudness: unknown;
  getCover: GeneratedMethodResults['getCover'];
  getSetting: GeneratedMethodResults['getSetting'];
  setSetting: GeneratedMethodResults['setSetting'];
  getPlatform: GeneratedMethodResults['getPlatform'];
  isSetup: GeneratedMethodResults['isSetup'];
  selectLibraryDir: string | null;
  resetDatabase: boolean;
  createPlaylist: number;
  getPlaylists: GeneratedMethodResults['getPlaylists'];
  addToPlaylist: boolean;
  addTracksToPlaylist: boolean;
  setPlaylistTracks: boolean;
  getPlaylistTracks: GeneratedMethodResults['getPlaylistTracks'];
  removeFromPlaylist: boolean;
  deletePlaylist: boolean;
  renamePlaylist: boolean;
  getLrc: string | null;
  setLrc: unknown;
  uploadLrc: unknown;
  removeLrc: unknown;
  saveLrcContent: unknown;
  saveCover: unknown;
  resetTrackFromFile: unknown;
  sendPlaybackState: boolean;
  getLoginItemSettings: Partial<LoginItemSettings>;
  setLoginItemSettings: boolean;
  openEq: boolean;
  getEqState: GeneratedMethodResults['getEqState'];
  setEq: boolean;
  setAppearance: boolean;
  setDiagnosticsEnabled: boolean;
  getDiagnosticsPath: string | null;
  clearDiagnostics: boolean;
  logDiagnostic: boolean;
  finishOnboarding: boolean;
  listPlugins: PluginManifest[];
  readPluginFile: string | null;
  openPluginsDir: boolean;
  uninstallPlugin: boolean;
}

export type ArgsOf<M extends BridgeMethod> = M extends keyof MethodArgs
  ? MethodArgs[M]
  : never;
export type ResultOf<M extends BridgeMethod> = M extends keyof MethodResults
  ? MethodResults[M]
  : unknown;

// Compile-time: every RPC method must declare its argument tuple. Adding a
// method to RPC_METHODS without typing it becomes a type error, not a runtime
// surprise.
type AssertNever<T extends never> = T;
export type BridgeArgsExhaustive = AssertNever<Exclude<BridgeMethod, keyof MethodArgs>>;
