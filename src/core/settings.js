import * as client from '@/core/client.js';

// Application settings keys and defaults — the one place that knows what
// persisted preferences exist.
//
// Before this, key names were string literals scattered across six files
// ('ui_mode' in two places, 'volume' in two, and so on). Nothing listed the
// full set, so a typo produced a silently-empty read and a write that stored a
// value nobody would ever read back — indistinguishable from "the setting does
// not exist yet". The Settings page and the native allowlist could also drift
// apart from the renderer without anything noticing.
//
// This module does NOT replace the client (src/core/client.js) — reads and
// writes still go through it. It supplies the names and defaults so those calls
// stop inventing strings at the call site.
//
// Plugin settings KEYS are deliberately not in KEYS: each manifest declares its
// own under the per-plugin namespace (`plugin.<id>.<key>`), with its own API,
// permission model and audit trail in src/plugins/. What does live here is the
// one codec those values are read and written through (bottom of this file), so
// the Plugins page and plugin code cannot disagree about their encoding.

/**
 * Canonical keys. Plugin-prefixed keys are built by src/plugins/, not here.
 *
 * The value is the key as the native host expects it — this is wire format, not
 * a free-form label, so renaming one is a migration, not a refactor.
 */
export const KEYS = Object.freeze({
  libraryDir: 'library_dir',
  importMode: 'import_mode',
  volume: 'volume',
  defaultVolume: 'default_volume',
  defaultVisualizer: 'default_visualizer',
  visualizerQuality: 'visualizer_quality',
  dynamicVolume: 'dynamic_volume',
  dynamicVolumeTarget: 'dynamic_volume_target',
  monoFont: 'mono_font',
  uiMode: 'ui_mode',
  sidebarCollapsed: 'sidebar_collapsed',
  trayEnabled: 'tray_enabled',
  trayNotify: 'tray_notify',
  startHidden: 'start_hidden',
  lyricsBackend: 'meta.lyricsBackend',
  coverBackend: 'meta.coverBackend',
  metadataBackend: 'meta.metadataBackend',
});

/**
 * Defaults for keys whose absence has a defined meaning.
 *
 * Only the keys that are actually read with a fallback belong here. A key
 * without an entry is genuinely optional and its readers must handle undefined —
 * listing a default nobody reads would be documentation that lies.
 */
export const DEFAULTS = Object.freeze({
  [KEYS.importMode]: 'copy',
  [KEYS.visualizerQuality]: 'balanced',
  // Kept as the stored string; must agree with DEFAULT_TARGET_DB in
  // features/playback/loudness.js (tests/settingsDefaults.test.js locks them
  // together so the UI and the player cannot disagree about the reference).
  [KEYS.dynamicVolumeTarget]: '-18',
  [KEYS.uiMode]: 'unified',
  [KEYS.lyricsBackend]: 'lrclib-lyrics',
  [KEYS.coverBackend]: 'itunes-cover',
  [KEYS.metadataBackend]: 'musicbrainz-meta',
});

/** The key with its default applied, or undefined when it has no default. */
export const defaultFor = (key) => DEFAULTS[key];

/** Every key the app persists, for tests and diagnostics. */
export const allKeys = () => Object.freeze(Object.values(KEYS));

/**
 * Coerce a stored value to a boolean.
 *
 * The host returns whatever sqlite holds, so the same logical toggle can arrive
 * as a real boolean, a number, or '1'/'true'/'yes'/'on'. Callers that each did
 * their own coercion disagreed on edge cases.
 */
export function asBool(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value == null) return false;
  if (typeof value === 'string') {
    const s = value.toLowerCase();
    return s === 'true' || s === '1' || s === '1.0' || s === 'yes' || s === 'on';
  }
  return false;
}

/** Stored toggles are written as '1'/'0' by the tray settings; keep that shape. */
export const boolToStored = (on) => (on ? '1' : '0');

// ── plugin settings codec ────────────────────────────────────────────────────
// Plugin settings are the only values stored as JSON text: `writePluginSetting`
// stringifies so a setting keeps its type when it comes back. Every other app
// setting is stored raw, and plugin settings used to be split between two
// readers — the Plugins page JSON.parsed, while `api.pluginSettings.get()` gave
// plugins the raw string. After editing the MusicBrainz endpoint/token in the
// UI, the plugin therefore received `"https://…"` (quotes included) and
// autocomplete silently stopped working. These four functions are the ONE
// codec for the `plugin.<id>.<key>` namespace; call sites must not JSON.parse
// or JSON.stringify a plugin setting themselves.
//
// Legacy rows are bare strings written before this codec existed ('token',
// '0.8', 'true'). JSON.parse throws on a non-JSON bare string, so a failed
// parse returns the raw value; a value that IS valid JSON ('0.8' → 0.8,
// 'true' → true) is restored to the type it had before the string was stored.

/** The native key a plugin setting lives under. */
export const pluginSettingKey = (pluginId, key) => `plugin.${pluginId}.${key}`;

/**
 * Decode one stored plugin setting.
 *
 * `raw` is whatever sqlite held: JSON text written by writePluginSetting, a
 * legacy bare string, or null when the setting was never written. Empty and
 * missing values fall back rather than decoding to '' — a cleared setting must
 * be indistinguishable from one that was never set.
 */
export function decodePluginSetting(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Encode one plugin setting for storage. The inverse of decodePluginSetting. */
export const encodePluginSetting = (value) => JSON.stringify(value);

/** Read a plugin setting through the codec, falling back on a failed read. */
export async function readPluginSetting(pluginId, key, fallback) {
  try {
    return decodePluginSetting(await client.settings.get(pluginSettingKey(pluginId, key)), fallback);
  } catch {
    return fallback;
  }
}

/** Write a plugin setting through the codec. */
export function writePluginSetting(pluginId, key, value) {
  return client.settings.set(pluginSettingKey(pluginId, key), encodePluginSetting(value));
}
