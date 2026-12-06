import { sanitizeSvgIcon } from '@/plugins/svgIcon';

export const API_VERSION = 1;

export const PERMISSIONS = [
  'http', 'player:read', 'player:write', 'audio:read',
  'metadata:read', 'metadata:write', 'metadata:admin',
  'settings:read', 'settings:write', 'settings:admin',
  'stats:read',
];

export const ACTIVATION_EVENTS = [
  'lyrics:fetch', 'cover:fetch', 'metadata:fetch', 'stats:query',
  'track:changed', 'playback:changed',
];

const WRITE_IMPLIES_READ = {
  'player:write': 'player:read',
  'metadata:write': 'metadata:read',
  'settings:write': 'settings:read',
};

export function normalizePermissions(perms: unknown): string[] {
  const out = new Set<string>();
  for (const p of Array.isArray(perms) ? perms : []) {
    if (!PERMISSIONS.includes(p as string)) continue;
    out.add(p as string);
    const implied = WRITE_IMPLIES_READ[p as keyof typeof WRITE_IMPLIES_READ];
    if (implied) out.add(implied);
  }
  return [...out];
}

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SETTING_TYPES = ['string', 'number', 'boolean', 'select'];
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TEXT = 4096;
const MAX_SETTINGS = 64;
const MAX_OPTIONS = 128;

/** Capabilities a plugin declares it provides. JSON manifests are untrusted
 *  data, so unknown capability keys are kept as `unknown` values. */
export interface PluginProvides {
  lyrics?: unknown;
  cover?: unknown;
  metadata?: unknown;
  stats?: unknown;
  [capability: string]: unknown;
}

export type PluginSettingType = 'string' | 'number' | 'boolean' | 'select';

/** One declarative setting a plugin declares in its manifest. */
export interface PluginSettingSpec {
  key: string;
  label?: string;
  description?: string;
  type?: PluginSettingType;
  options?: string[];
  default?: unknown;
  min?: number;
  max?: number;
  [field: string]: unknown;
}

/** A manifest after `validateManifest` accepted it: the fields the host relies
 *  on are normalised, everything else is preserved verbatim. */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string;
  icon?: string;
  apiVersion: number;
  main: string;
  permissions: string[];
  activationEvents: string[];
  provides: PluginProvides;
  notice?: string;
  settings: PluginSettingSpec[];
  [field: string]: unknown;
}

/** `ok: false` carries the validation errors; `ok: true` carries the
 *  normalised manifest. Keep both fields optional so callers can read the
 *  result without narrowing first (the registry does for display manifests). */
export interface ManifestValidation {
  ok: boolean;
  errors?: string[];
  manifest?: PluginManifest;
}

export function validateManifest(raw: unknown): ManifestValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['manifest is not an object'] };
  const source = raw as Record<string, unknown>;
  try {
    if (JSON.stringify(raw).length > MAX_MANIFEST_BYTES) return { ok: false, errors: ['manifest: too large'] };
  } catch { return { ok: false, errors: ['manifest invalid: not serializable'] }; }
  if (typeof source.id !== 'string' || !ID_RE.test(source.id)) errors.push('id: must match [a-z0-9][a-z0-9-]{1,63}');
  if (typeof source.name !== 'string' || !source.name.trim() || source.name.length > MAX_TEXT) errors.push('name: required (max 4096 chars)');
  if (typeof source.version !== 'string' || !source.version || source.version.length > 256) errors.push('version: required (max 256 chars)');
  for (const key of ['description', 'author', 'homepage']) {
    const value = source[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > MAX_TEXT)) errors.push(`${key}: max 4096 chars`);
  }
  if (source.apiVersion !== API_VERSION) errors.push(`apiVersion: must be ${API_VERSION}`);
  const main = source.main;
  if (typeof main !== 'string' || !/^[^./][^]*\.js$/.test(main) || main.includes('..')) {
    errors.push('main: must be a .js file inside the plugin directory');
  }
  const perms: unknown[] = Array.isArray(source.permissions) ? source.permissions : [];
  for (const p of perms) {
    if (!PERMISSIONS.includes(p as string)) errors.push(`permissions: unknown "${p}"`);
  }
  const events: unknown[] = Array.isArray(source.activationEvents) ? source.activationEvents : [];
  for (const e of events) {
    if (!ACTIVATION_EVENTS.includes(e as string)) errors.push(`activationEvents: unknown "${e}"`);
  }
  const provides = (source.provides || {}) as Record<string, unknown>;
  if (provides.lyrics && !events.includes('lyrics:fetch')) errors.push('provides.lyrics requires activationEvents lyrics:fetch');
  if (provides.cover && !events.includes('cover:fetch')) errors.push('provides.cover requires activationEvents cover:fetch');
  if (provides.metadata && !events.includes('metadata:fetch')) errors.push('provides.metadata requires activationEvents metadata:fetch');
  if (provides.metadata && !perms.includes('metadata:write')) errors.push('provides.metadata requires permission metadata:write');
  if (provides.stats && !events.includes('stats:query')) errors.push('provides.stats requires activationEvents stats:query');
  if (provides.stats && !perms.includes('stats:read')) errors.push('provides.stats requires permission stats:read');
  // Provider hooks are persisted by the host on the plugin's behalf, so a
  // provider must explicitly request the write permission it relies on —
  // otherwise the permission model would let any lyrics/cover backend write
  // to the library without ever being granted metadata:write.
  if ((provides.lyrics || provides.cover) && !perms.includes('metadata:write')) {
    errors.push('provides.lyrics/cover requires permission metadata:write');
  }
  const notice = source.notice;
  if (notice !== undefined) {
    if (typeof notice !== 'string' || !notice.trim() || notice.length > 512) {
      errors.push('notice: must be a non-empty string (max 512 chars)');
    }
  }
  const icon = source.icon;
  if (icon !== undefined) {
    // Icon must be a sanitizable inline SVG (allowlisted elements/attrs,
    // no scripts/handlers); invalid icons fail the manifest.
    if (typeof icon !== 'string' || !sanitizeSvgIcon(icon)) {
      errors.push('icon: must be a valid inline SVG string');
    }
  }
  const settingsRaw = source.settings;
  if (settingsRaw !== undefined) {
    if (!Array.isArray(settingsRaw) || settingsRaw.length > MAX_SETTINGS) errors.push(`settings: must be an array (max ${MAX_SETTINGS})`);
    else {
      for (const entry of settingsRaw) {
        if (!entry || typeof entry !== 'object') { errors.push('settings: invalid entry'); continue; }
        const setting = entry as Record<string, unknown>;
        if (typeof setting.key !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(setting.key)) errors.push('settings: key must match [a-zA-Z0-9_.-]{1,64}');
        if (!SETTING_TYPES.includes(setting.type as string)) errors.push(`settings: "${String(setting.key)}" has unknown type "${String(setting.type)}"`);
        if (setting.type === 'select') {
          const options = setting.options;
          if (!Array.isArray(options) || options.length === 0 || options.length > MAX_OPTIONS) {
            errors.push(`settings: "${String(setting.key)}" select needs a non-empty options array`);
          } else if (!options.every((o: unknown) => typeof o === 'string')) {
            errors.push(`settings: "${String(setting.key)}" select options must be strings`);
          } else if (options.some((o: unknown) => typeof o === 'string' && o.length > 512)) {
            errors.push(`settings: "${String(setting.key)}" select options max length is 512`);
          } else if (setting.default !== undefined && !options.includes(setting.default as string)) {
            errors.push(`settings: "${String(setting.key)}" default must be one of its options`);
          }
        }
        if (setting.type === 'number') {
          const min = setting.min;
          const max = setting.max;
          if (!Number.isFinite(min) || !Number.isFinite(max)) {
            errors.push(`settings: "${String(setting.key)}" number needs finite min/max`);
          } else if ((min as number) > (max as number)) {
            errors.push(`settings: "${String(setting.key)}" min must not exceed max`);
          } else if (setting.default !== undefined
            && (typeof setting.default !== 'number' || !Number.isFinite(setting.default) || setting.default < (min as number) || setting.default > (max as number))) {
            errors.push(`settings: "${String(setting.key)}" default must be a number within [min, max]`);
          }
        }
        if ((setting.type === 'boolean' || setting.type === 'string')
          && (setting.min !== undefined || setting.max !== undefined)) {
          errors.push(`settings: "${String(setting.key)}" ${String(setting.type)} cannot declare min/max`);
        }
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      id: source.id as string, name: source.name as string, version: source.version as string,
      description: (source.description as string) || '', author: (source.author as string) || '',
      homepage: (source.homepage as string) || '',
      icon: icon !== undefined ? sanitizeSvgIcon(icon) as string : undefined,
      apiVersion: source.apiVersion as number, main: source.main as string,
      permissions: normalizePermissions(perms),
      activationEvents: events as string[], provides: provides as PluginProvides,
      notice: notice !== undefined ? notice as string : undefined,
      settings: (settingsRaw as PluginSettingSpec[] | undefined) || [],
    },
  };
}
