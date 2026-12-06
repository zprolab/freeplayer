// Plugin settings codec. Plugin settings are the only values stored as JSON
// text: writePluginSetting stringifies so a setting keeps its type when it comes
// back. Legacy rows are bare strings; a failed parse returns the raw value.
import { settings } from '@/platform/settings';

/** The native key a plugin setting lives under. */
export const pluginSettingKey = (pluginId: string, key: string): string => `plugin.${pluginId}.${key}`;

/**
 * Decode one stored plugin setting. Empty and missing values fall back rather
 * than decoding to '' — a cleared setting must be indistinguishable from one
 * that was never set.
 */
export function decodePluginSetting(raw: unknown, fallback: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Encode one plugin setting for storage. The inverse of decodePluginSetting. */
export const encodePluginSetting = (value: unknown): string => JSON.stringify(value);

/** Read a plugin setting through the codec, falling back on a failed read. */
export async function readPluginSetting(pluginId: string, key: string, fallback: unknown): Promise<unknown> {
  try {
    return decodePluginSetting(await settings.get(pluginSettingKey(pluginId, key)), fallback);
  } catch {
    return fallback;
  }
}

/** Write a plugin setting through the codec. */
export function writePluginSetting(pluginId: string, key: string, value: unknown): Promise<unknown> {
  return settings.set(pluginSettingKey(pluginId, key), encodePluginSetting(value));
}
