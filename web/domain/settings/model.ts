// Settings wire keys and codecs. These strings are shared with the native host
// and the legacy app, so they are data format: renaming one is a migration.
// The store below is the only place that reads/writes them.

export const SETTING_KEYS = {
  libraryDir: 'library_dir',
  importMode: 'import_mode',
  trayEnabled: 'tray_enabled',
  trayNotify: 'tray_notify',
  startHidden: 'start_hidden',
  volume: 'volume',
  defaultVolume: 'default_volume',
  defaultVisualizer: 'default_visualizer',
  visualizerQuality: 'visualizer_quality',
  dynamicVolume: 'dynamic_volume',
  dynamicVolumeTarget: 'dynamic_volume_target',
  monoFont: 'mono_font',
  uiMode: 'ui_mode',
  sidebarCollapsed: 'sidebar_collapsed',
  playMode: 'play_mode',
  lyricsBackend: 'meta.lyricsBackend',
  coverBackend: 'meta.coverBackend',
  metadataBackend: 'meta.metadataBackend',
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

/** Defaults for keys whose absence has a defined meaning (same values the
 *  legacy app persisted; dynamic_volume_target must agree with
 *  DEFAULT_TARGET_DB in domain/playback/loudness). */
export const SETTING_DEFAULTS: Partial<Record<SettingKey, string>> = {
  [SETTING_KEYS.importMode]: 'copy',
  [SETTING_KEYS.visualizerQuality]: 'balanced',
  [SETTING_KEYS.dynamicVolumeTarget]: '-18',
  [SETTING_KEYS.uiMode]: 'unified',
  [SETTING_KEYS.lyricsBackend]: 'lrclib-lyrics',
  [SETTING_KEYS.coverBackend]: 'itunes-cover',
  [SETTING_KEYS.metadataBackend]: 'musicbrainz-meta',
};

export function parseBoolSetting(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

export function parseNumberSetting(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function boolToStored(value: boolean): string {
  return value ? '1' : '0';
}

/** The string form `setSetting` expects (the host stores strings). */
export function encodeSetting(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}
