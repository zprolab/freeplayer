import * as client from './client';

// Application settings keys and defaults — the one place that knows what
// persisted preferences exist.
//
// Plugin settings KEYS are deliberately not in KEYS: each manifest declares its
// own under the per-plugin namespace (`plugin.<id>.<key>`), with its own API and
// audit trail in plugins/. What does live here is the one codec those values are
// read and written through (bottom of this file).

/**
 * Canonical keys. The value is the key as the native host expects it — this is
 * wire format, not a free-form label, so renaming one is a migration.
 */
// Backbone integration: the wire keys, defaults and boolean/number codecs now
// live in the typed backbone model (domain/settings/model.ts). This module keeps
// the legacy import surface (`KEYS`, `DEFAULTS`, `asBool`, …, plugin-settings
// codec) so the UI and plugin runtime need no edits.
import {
  SETTING_DEFAULTS,
  SETTING_KEYS,
  boolToStored as backboneBoolToStored,
  parseBoolSetting,
} from '@/domain/settings/model';

export const KEYS = SETTING_KEYS;

export type SettingKey = (typeof KEYS)[keyof typeof KEYS];

/** Defaults exposed as a plain key→string table (legacy call sites index it). */
export const DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  ...(SETTING_DEFAULTS as Record<string, string>),
});

/** The key with its default applied, or undefined when it has no default. */
export const defaultFor = (key: string): string | undefined => DEFAULTS[key];

/** Every key the app persists, for tests and diagnostics. */
export const allKeys = (): readonly string[] => Object.freeze(Object.values(KEYS));

/**
 * Coerce a stored value to a boolean. The host returns whatever sqlite holds, so
 * the same logical toggle can arrive as a real boolean, a number, or
 * '1'/'true'/'yes'/'on'.
 */
export const asBool = (value: unknown): boolean => parseBoolSetting(value);

/** Stored toggles are written as '1'/'0' by the tray settings; keep that shape. */
export const boolToStored = (on: boolean): string => backboneBoolToStored(on);

// ── plugin settings codec ───────────────────────────────────────────────────
// Plugin settings are the only values stored as JSON text: `writePluginSetting`
// stringifies so a setting keeps its type when it comes back. Legacy rows are
// bare strings; a failed parse returns the raw value.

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
    return decodePluginSetting(await client.settings.get(pluginSettingKey(pluginId, key)), fallback);
  } catch {
    return fallback;
  }
}

/** Write a plugin setting through the codec. */
export function writePluginSetting(pluginId: string, key: string, value: unknown): Promise<unknown> {
  return client.settings.set(pluginSettingKey(pluginId, key), encodePluginSetting(value));
}
