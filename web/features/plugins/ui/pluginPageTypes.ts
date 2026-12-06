// ── Plugin runtime contract ─────────────────────────────────────────────────
// The registry/metadata-registry modules are still JS-shaped (their migration
// is tracked separately), so the plugin page and its pieces declare the slice
// of their public surface they consume. Keeping the structural types here means
// the page stays checkable without depending on the runtime module's internal
// shapes.

import type { Track } from '@web/contract/models';
import type { MetaTrack } from '@/features/metadata/metaPersistence';
import type { MetadataRegistry } from '@/plugins/metadataRegistry';

export type PluginStatus = 'disabled' | 'enabled' | 'active' | 'incompatible' | 'error';

export interface PluginProvides {
  lyrics?: boolean;
  cover?: boolean;
  metadata?: boolean;
  stats?: boolean;
}

export interface PluginSettingOption {
  label?: string;
  value?: string;
}

export interface PluginSettingDeclaration {
  key: string;
  type: string;
  label?: string;
  description?: string;
  default?: unknown;
  min?: number;
  max?: number;
  options?: Array<string | PluginSettingOption>;
}

export interface PluginManifestInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  icon?: string;
  provides?: PluginProvides;
  permissions?: string[];
  settings?: PluginSettingDeclaration[];
  notice?: string;
}

export interface PluginPermissionsState {
  enabled: boolean;
  granted: string[];
}

/** One audit row. `at` is an ISO timestamp (string) from the registry; the log
 *  detail is whatever the operation passed, so it can be a number (track id). */
export interface PluginAuditEntry {
  at: string | number;
  op: string;
  detail?: string | number;
  ok: boolean;
}

export interface PluginRecord {
  id: string;
  status: PluginStatus;
  manifest: PluginManifestInfo;
  perms: PluginPermissionsState;
  lastError?: string;
  builtin?: boolean;
  /** Extra registry fields (activation callbacks, hooks, ...) are forwarded
   *  through the page untouched. */
  [field: string]: unknown;
}

export interface PluginRegistry {
  refresh(): Promise<void>;
  getPlugins(): PluginRecord[];
  getPlugin(id: string): PluginRecord | undefined;
  invokeHook(id: string, name: string, payload?: unknown): Promise<unknown>;
  enable(id: string, grants: string[]): Promise<void>;
  disable(id: string): Promise<void>;
  getAuditLog(pluginId: string): PluginAuditEntry[];
  emit(channel: string, payload: unknown): void;
  subscribe(channel: string, callback: (payload: unknown) => void): void;
}

/** The metadata registry surface the plugin page and the shell consume. The
 *  runtime module owns the shape; keeping the alias means the page cannot drift
 *  from it. */
export type PluginMetaRegistry = MetadataRegistry;

/** A backfill track is a full library row that also carries the structural
 *  metadata subset the provider hooks accept. */
export type BackfillTrack = Track & MetaTrack;

export interface PluginRuntime {
  registry: PluginRegistry;
  meta: PluginMetaRegistry;
}

export interface PluginPageProps {
  registry: PluginRegistry;
  meta: PluginMetaRegistry | null;
  tracks?: Track[];
}

export type BackfillKind = 'lyrics' | 'cover' | 'metadata';

export interface BackfillProgress {
  key: string;
  done: number;
  total: number;
  ok: number;
  fail: number;
  noMatch: number;
}

/** Detail-panel settings store: plugin settings are namespaced per plugin id,
 *  while the three backend selects live at the top level (legacy shape). */
export interface PluginSettingsValues {
  lyricsBackend?: string;
  coverBackend?: string;
  metadataBackend?: string;
  [scope: string]: unknown;
}
