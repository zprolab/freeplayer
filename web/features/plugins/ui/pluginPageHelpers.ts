// Pure helpers shared by the plugin page and its extracted pieces. No React in
// here: these are the small type guards/labels the page used to define inline,
// kept in one place so every piece renders identical text.

import { sanitizeSvgIcon } from '@/plugins/svgIcon';
import type { BackfillKind, PluginSettingsValues } from './pluginPageTypes';

const PERM_DESC: Record<string, string> = {
  http: 'Make network requests (GET) — HTTPS only; loopback and LAN addresses are blocked',
  'player:read': 'Read playback state and current track',
  'player:write': 'Control playback, volume, queue',
  'audio:read': 'Access the current audio file (media:// URL)',
  'metadata:read': 'Read track metadata, lyrics, artwork',
  'metadata:write': 'Save lyrics/artwork, edit track info',
  'metadata:admin': 'Delete metadata and tracks',
  'settings:read': 'Read global settings',
  'settings:write': 'Write global settings',
  'settings:admin': 'Reset the database (not exposed in v1)',
  'stats:read': 'Query listening history, tracks and playlists',
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read one declared setting value (falling back exactly like the old
 *  `values[plugin]?.[key] ?? default` expression). */
export function settingValue(
  values: PluginSettingsValues,
  pluginId: string,
  key: string,
  fallback: unknown,
): unknown {
  const scoped = values[pluginId];
  const stored = isRecord(scoped) ? scoped[key] : undefined;
  return stored ?? fallback;
}

export function settingText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

export function storedText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : value == null ? undefined : String(value);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Icon string is only ever injected as HTML through the SVG sanitizer —
// never raw. Error/incompatible plugins keep their raw (unvalidated)
// manifest, so this second gate matters even though the registry sanitizes.
export function renderableIcon(icon: unknown): { svg: string | null; img: string | null } {
  if (typeof icon !== 'string' || !icon) return { svg: null, img: null };
  if (icon.includes('<')) return { svg: sanitizeSvgIcon(icon), img: null };
  return { svg: null, img: null };
}

export function permDesc(perm: string): string {
  return PERM_DESC[perm] || 'Access requested by this plugin';
}

/** The wording used for a backfill kind: lowercase plural for prose ("Refetch
 *  all lyrics?") and the title-case noun for button labels ("Fetch All Missing
 *  Lyrics"). */
export function backfillWords(kind: BackfillKind): { plural: string; title: string } {
  if (kind === 'lyrics') return { plural: 'lyrics', title: 'Lyrics' };
  if (kind === 'cover') return { plural: 'covers', title: 'Covers' };
  return { plural: 'metadata', title: 'Metadata' };
}
