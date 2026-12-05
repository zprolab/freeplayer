// Settings keys are wire format shared with the native host and the legacy app;
// renaming one is a data migration. Keep them in one place.

export const SETTING_KEYS = {
  volume: 'volume',
  dynamicVolume: 'dynamic_volume',
  dynamicVolumeTarget: 'dynamic_volume_target',
  sidebarCollapsed: 'sidebar_collapsed',
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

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
