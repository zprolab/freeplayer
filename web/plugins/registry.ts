import { validateManifest, normalizePermissions, PERMISSIONS, API_VERSION } from '@/plugins/manifest';
import { sanitizeSvgIcon } from '@/plugins/svgIcon';
import { loadPermissions, persistPermissions, clearPermissions, type PersistedPermissions } from '@/plugins/permissions';
import { createEventBus, EVENT_CHANNELS, hookTimeout, asPluginHook } from '@/plugins/hooks';
import type { LoadedPlugin, PluginEntry } from '@/plugins/loader';

const AUDIT_LIMIT = 200;
const EVENT_TO_HOOK: Record<string, { activation: string; hook: string }> = {
  trackChanged: { activation: 'track:changed', hook: 'onTrackChanged' },
  playbackChanged: { activation: 'playback:changed', hook: 'onPlaybackChanged' },
};

// Fields a plugin may see from a track event without `player:read`. Paths and
// filenames are deliberately absent: the same data through api.player.getTrack
// is permission-gated, so the hook path must not be a bypass.
const PUBLIC_TRACK_FIELDS = [
  'id', 'title', 'artist', 'album', 'track_number', 'disc_number', 'genre',
  'year', 'duration', 'file_format', 'bitrate', 'sample_rate', 'channels',
  'cover_source', 'meta_source', 'lyrics_source', 'imported_at',
];

export type PluginStatus = 'disabled' | 'enabled' | 'active' | 'error' | 'incompatible';

/** Capabilities shown to the page. Manifests of error-status plugins are
 *  unvalidated raw data, so the normalised view only promises booleans for the
 *  known capabilities and `unknown` for anything else. */
export interface PluginProvidesView {
  lyrics?: boolean;
  cover?: boolean;
  metadata?: boolean;
  stats?: boolean;
  [capability: string]: unknown;
}

/** One declarative setting in the view manifest the page renders. Error-status
 *  manifests are normalised for display (key/label/options always present, the
 *  rest preserved verbatim). */
export interface PluginSettingView {
  key: string;
  type: string;
  label?: string;
  description?: string;
  options?: string[];
  default?: unknown;
  min?: number;
  max?: number;
  [field: string]: unknown;
}

/** The manifest record the page displays. Disabled plugins carry the fully
 *  validated manifest; error/incompatible ones carry a display-normalised raw
 *  manifest (icon sanitised, settings/permissions coerced to arrays). */
export interface PluginManifestView {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  homepage: string;
  icon?: string;
  apiVersion?: number;
  main?: string;
  permissions: string[];
  activationEvents: string[];
  provides: PluginProvidesView;
  notice?: string;
  settings: PluginSettingView[];
  [field: string]: unknown;
}

/** One audit entry: the timestamp is the ISO string captured when the op ran,
 *  `detail` is the op payload (a result string or a track id). */
export interface AuditEntry {
  at: string;
  op: string;
  detail: string | number;
  ok: boolean;
  [field: string]: unknown;
}

/** The plugin record the registry (and the Plugins page) lists. */
export interface PluginRecord {
  id: string;
  manifest: PluginManifestView;
  builtin: boolean;
  status: PluginStatus;
  perms: PersistedPermissions;
  lastError: string;
  hooks: Record<string, unknown> | null;
  deactivate: (() => void) | null;
  api: LoadedPlugin | null;
  module?: unknown;
  _activating?: Promise<PluginRecord> | null;
  [field: string]: unknown;
}

/** One row of the native `listPlugins` reply: only the id is trusted; the raw
 *  manifest JSON is validated before use. */
interface PluginSourceRow {
  id: string;
  manifestRaw: unknown;
  builtin?: boolean;
  [field: string]: unknown;
}

export interface RegisterBuiltinInput {
  id: string;
  manifestRaw: unknown;
  builtin?: boolean;
  module?: unknown;
}

export interface RegistryLoader {
  activate(id: string, entry: PluginEntry): Promise<LoadedPlugin>;
}

export interface RegistryDeps {
  listPlugins: () => Promise<unknown>;
  readFile: (pluginId: string, rel: string) => Promise<unknown>;
  loader: RegistryLoader;
  log: (pluginId: string, level: string, msg: string) => void;
  getSetting: (key: string) => Promise<unknown>;
  setSetting: (data: { key: string; value: string }) => Promise<unknown>;
  uninstallPlugin: (id: string) => Promise<unknown>;
}

/** The registry surface consumed by the page and the app shell. */
export interface PluginRegistry {
  discover(): Promise<void>;
  registerBuiltin(input: RegisterBuiltinInput): void;
  restoreState(): Promise<void>;
  refresh(): Promise<void>;
  enable(id: string, granted: string[]): Promise<void>;
  disable(id: string): Promise<void>;
  ensureActive(id: string): Promise<PluginRecord>;
  invokeHook(id: string, name: string, payload: unknown): Promise<unknown>;
  emit(channel: string, payload: unknown): Promise<void>;
  subscribe(channel: string, cb: (payload: unknown) => void): void;
  getPlugins(): PluginRecord[];
  getPlugin(id: string): PluginRecord | undefined;
  logOp(pluginId: string, op: string, detail: string | number, ok?: boolean): void;
  getAuditLog(pluginId: string): AuditEntry[];
  uninstall(id: string): Promise<void>;
}

function hookPayloadFor(channel: string, payload: unknown, granted: unknown): unknown {
  if (channel !== 'trackChanged') return payload; // playbackChanged carries no paths
  if (Array.isArray(granted) && granted.includes('player:read')) return payload;
  if (!payload || typeof payload !== 'object') return payload;
  const source = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_TRACK_FIELDS) {
    if (key in source) out[key] = source[key];
  }
  return out;
}

/** Classify one plugin source row. The manifest property read stays inside the
 *  try so a hostile row with a throwing getter degrades to an error record
 *  instead of aborting discovery. */
function classify(raw: { manifestRaw?: unknown }): { status: PluginStatus; lastError: string } {
  try {
    if (raw.manifestRaw && (raw.manifestRaw as Record<string, unknown>).apiVersion !== API_VERSION) {
      const version = (raw.manifestRaw as Record<string, unknown>).apiVersion;
      return { status: 'incompatible', lastError: `apiVersion ${String(version)} != ${API_VERSION}` };
    }
    const r = validateManifest(raw.manifestRaw);
    return r.ok
      ? { status: 'disabled', lastError: '' }
      : { status: 'error', lastError: (r.errors ?? []).join('; ') };
  } catch (err) {
    return { status: 'error', lastError: `manifest invalid: ${String((err as { message?: unknown }).message || err)}` };
  }
}

// For error/incompatible records the raw manifest is kept for display, but
// its icon must NEVER be injected as HTML — it was never validated by
// validateManifest. Sanitize it through the same sanitizer the validator
// uses (sanitizeSvgIcon) or drop it entirely. A hostile manifest with
// throwing getters degrades to an empty display manifest.
function displayManifest(manifestRaw: unknown, status: PluginStatus): PluginManifestView {
  if (status === 'disabled') return validateManifest(manifestRaw).manifest as PluginManifestView;
  let m: Record<string, unknown>;
  try {
    m = manifestRaw && typeof manifestRaw === 'object' ? { ...(manifestRaw as Record<string, unknown>) } : {};
  } catch {
    m = {};
  }
  if (typeof m.icon === 'string') m.icon = sanitizeSvgIcon(m.icon) || undefined;
  else m.icon = undefined;
  // These records were never validated, so every field the UI iterates or
  // renders as text must be normalised: a manifest with `settings: {}` (or
  // `permissions: "x"`, or a settings entry with no `options`) made
  // `(p.manifest.settings || []).map(...)` throw and blank the whole page —
  // and src/ has no ErrorBoundary to catch a render throw.
  const rawSettings = m.settings;
  m.settings = (Array.isArray(rawSettings) ? rawSettings : [])
    .filter((s: unknown) => s && typeof s === 'object')
    .map((s: unknown) => {
      const entry = s as Record<string, unknown>;
      return {
        ...entry,
        key: String(entry.key ?? ''),
        label: entry.label == null ? String(entry.key ?? '') : String(entry.label),
        description: entry.description == null ? undefined : String(entry.description),
        // The <select> branch maps over options unconditionally.
        options: Array.isArray(entry.options) ? entry.options : [],
      };
    });
  m.permissions = Array.isArray(m.permissions) ? m.permissions.filter((p: unknown) => typeof p === 'string') : [];
  m.activationEvents = Array.isArray(m.activationEvents) ? m.activationEvents : [];
  m.provides = m.provides && typeof m.provides === 'object' ? m.provides : {};
  for (const key of ['name', 'version', 'description', 'author']) {
    const value = m[key];
    if (value != null && typeof value !== 'string') m[key] = String(value);
  }
  return m as unknown as PluginManifestView;
}

export function createRegistry(deps: RegistryDeps): PluginRegistry {
  const { listPlugins, readFile, loader, log, getSetting, setSetting, uninstallPlugin } = deps;
  const plugins = new Map<string, PluginRecord>();
  const audit = new Map<string, AuditEntry[]>();
  // Built-in ids are reserved: a user directory with the same name must not
  // replace the built-in and inherit its granted permissions. Built-ins are
  // registered before discover(), so the set is complete by then.
  const builtinIds = new Set<string>();
  const events = createEventBus();

  function record(id: string, patch: Partial<PluginRecord>): void {
    const p = plugins.get(id);
    if (p) Object.assign(p, patch);
  }

  async function discover(): Promise<void> {
    const seen = new Set<string>();
    const userList = (await listPlugins()) as PluginSourceRow[];
    for (const raw of userList) {
      if (builtinIds.has(raw.id)) {
        // Do not replace the built-in, and do not let the directory inherit its
        // permissions: that was a silent privilege escalation.
        log(raw.id, 'warn', 'ignored user plugin: id is reserved by a built-in plugin');
        continue;
      }
      seen.add(raw.id);
      const cls = classify(raw);
      const existing = plugins.get(raw.id);
      // Replacing a record must not orphan an active plugin instance: its
      // worker/blob resources are released by deactivate, otherwise blob
      // URLs leak and event-bus listeners stay registered.
      if (existing && existing.status === 'active' && existing.deactivate) {
        try { existing.deactivate(); } catch { /* isolated */ }
        existing.hooks = null;
        existing.deactivate = null;
        existing.api = null;
      }
      plugins.set(raw.id, {
        id: raw.id,
        manifest: displayManifest(raw.manifestRaw, cls.status),
        builtin: false,
        status: cls.status,
        perms: existing?.perms || { enabled: false, granted: [] },
        lastError: cls.lastError,
        hooks: null, deactivate: null, api: null,
      });
    }
    for (const [id, rec] of plugins) {
      if (!seen.has(id) && !rec.builtin) plugins.delete(id); // user plugin removed from disk
    }
  }

  function registerBuiltin({ id, manifestRaw, module }: RegisterBuiltinInput): void {
    builtinIds.add(id);
    const cls = classify({ manifestRaw });
    plugins.set(id, {
      id,
      manifest: displayManifest(manifestRaw, cls.status),
      builtin: true,
      status: cls.status,
      perms: { enabled: false, granted: [] },
      lastError: cls.lastError,
      hooks: null, deactivate: null, api: null,
      module,
    });
  }

  async function restoreState(): Promise<void> {
    for (const [id, rec] of plugins) {
      // Only pristine 'disabled' plugins may resurrect from persisted perms;
      // 'error'/'incompatible' plugins must never silently flip back to
      // enabled just because an old permission blob exists.
      if (rec.status !== 'disabled') continue;
      // The persisted blob is bound to the plugin's manifest identity (see
      // permissions.js): a blob written by a DIFFERENT plugin that reused this
      // directory id comes back as disabled/no-grants, which forces the
      // first-time consent dialog again. Builtins are trusted and unaffected.
      const perms = await loadPermissions(id, getSetting, {
        manifest: rec.manifest,
        builtin: rec.builtin,
      });
      rec.perms = perms;
      if (perms.enabled) rec.status = 'enabled';
    }
  }

  // Only 'disabled' (fresh or after disable) plugins may be enabled; an
  // 'error' plugin (failed validation) must never be force-enabled, and
  // 'incompatible' never. 'enabled'/'active' are accepted so the permission
  // tab (updateGrants) can persist grant changes — for an active plugin the
  // new grants are pushed into the running worker via setGranted; the
  // direct (builtin) path re-applies them on next enable.
  async function enable(id: string, granted: string[]): Promise<void> {
    const p = plugins.get(id);
    if (!p) throw new Error(`cannot enable ${id}: unknown plugin`);
    if (p.status !== 'disabled' && p.status !== 'enabled' && p.status !== 'active') {
      throw new Error(`cannot enable ${id}: status ${p.status}`);
    }
    // Grants are intersected with the known permission set so a caller
    // cannot smuggle unvalidated strings into the persisted grant blob.
    const clean = normalizePermissions((granted || []).filter((g) => PERMISSIONS.includes(g)));
    p.perms = { enabled: true, granted: clean };
    await persistPermissions(id, p.perms, setSetting, {
      manifest: p.manifest,
      builtin: p.builtin,
    });
    if (p.status === 'active' && p.api?.setGranted) {
      p.api.setGranted(clean);
    }
    if (p.status !== 'active') p.status = 'enabled';  }

  async function disable(id: string): Promise<void> {
    const p = plugins.get(id);
    if (!p) return;
    if (p.status === 'active' && p.deactivate) {
      try { p.deactivate(); } catch { /* isolated */ }
    }
    events.removeOwner(id);
    p.status = 'disabled';
    p.hooks = null; p.deactivate = null; p.api = null;
    p.perms.enabled = false;
    await persistPermissions(id, p.perms, setSetting, {
      manifest: p.manifest,
      builtin: p.builtin,
    });
  }

  async function ensureActive(id: string): Promise<PluginRecord> {
    const p = plugins.get(id);
    if (!p) throw new Error(`unknown plugin ${id}`);
    if (p.status === 'active') return p;
    if (p.status !== 'enabled') throw new Error(`plugin ${id} is not enabled`);
    // Concurrent callers (two emits/invokes in the same tick) must share one
    // activation, not double-activate the worker (orphaned blob URLs, hooks
    // running twice).
    if (p._activating) return p._activating;
    const activation = (async (): Promise<PluginRecord> => {
      try {
        // Re-validate the manifest right before activation: an error-status
        // plugin may carry a raw manifest whose main/provides/permissions
        // were never validated. If validation fails, stay error/disabled.
        const v = validateManifest(p.manifest);
        if (!v.ok) {
          p.status = 'error';
          p.lastError = `manifest invalid at activation: ${(v.errors ?? []).join('; ')}`;
          log(id, 'error', p.lastError);
          throw new Error(p.lastError);
        }
        const res = await loader.activate(id, {
          manifest: v.manifest!, builtin: p.builtin, module: p.module, readFile,
          granted: p.perms.granted,
        });
        p.hooks = res.hooks;
        p.deactivate = res.deactivate;
        // The loader result carries the permission-wrapped api plus (for
        // worker plugins) setGranted so grant edits can re-wrap the host
        // executor while the plugin stays active.
        p.api = res;
        // A worker crash AFTER activation must not leave a dead worker shown
        // as active: mark the record error-ed so the UI reflects it and
        // future invokes stop dispatching into a terminated worker.
        res.onCrash?.((message: string) => {
          if (p.status !== 'active') return;
          p.status = 'error';
          p.lastError = `worker crashed: ${message}`;
          p.hooks = null; p.deactivate = null; p.api = null;
          log(id, 'error', p.lastError);
        });
        p.status = 'active';
        p.lastError = '';
        return p;
      } catch (err) {
        p.status = 'error';
        p.lastError = String((err as { message?: unknown }).message || err);
        throw err;
      } finally {
        p._activating = null; // cleared so a later retry is possible
      }
    })();
    p._activating = activation;
    return activation;
  }

  // invokeHook records the failure (lastError + audit) and then REJECTS —
  // callers like metadataRegistry rely on the rejection to distinguish
  // 'plugin-error' (timeout/missing hook) from 'not-found' (empty result).
  // Event emission wraps it in a catch so one broken plugin can't stall
  // delivery to the others.
  async function invokeHook(id: string, name: string, payload: unknown): Promise<unknown> {
    const p = plugins.get(id);
    if (!p || (p.status !== 'enabled' && p.status !== 'active')) return null;
    try {
      const rec = await ensureActive(id);
      // `hooks` is guaranteed non-null here; the cast preserves the original
      // TypeError-then-reject path if a crash raced the activation.
      const hooks = rec.hooks as Record<string, unknown>;
      const fn = asPluginHook(hooks[name]);
      if (!fn) return null;
      const res = await hookTimeout(() => fn(payload), 15000);
      logOp(id, `hook:${name}`, 'ok', true);
      return res;
    } catch (err) {
      const message = String((err as { message?: unknown }).message || err);
      record(id, { lastError: message });
      log(id, 'error', `hook ${name}: ${message}`);
      logOp(id, `hook:${name}`, message, false);
      throw err;
    }
  }

  async function emit(channel: string, payload: unknown): Promise<void> {
    if (!(EVENT_CHANNELS as readonly string[]).includes(channel)) throw new Error(`unknown channel ${channel}`);
    events.emit(channel, payload);
    const map = EVENT_TO_HOOK[channel]!;
    const targets: Array<{ id: string; payload: unknown }> = [];
    for (const [id, p] of plugins) {
      if (p.status !== 'enabled' && p.status !== 'active') continue;
      // Raw manifests of error plugins may lack activationEvents entirely.
      if (!(p.manifest.activationEvents || []).includes(map.activation)) continue;
      targets.push({ id, payload: hookPayloadFor(channel, payload, p.perms?.granted) });
    }
    // Delivery is concurrent (Promise.all) — a 15s hook timeout in one
    // plugin must not stall the others. Each failure is isolated; the
    // error path of invokeHook already recorded lastError + audit.
    await Promise.all(targets.map(({ id, payload: forPlugin }) =>
      invokeHook(id, map.hook, forPlugin).catch(() => null)));
  }

  function logOp(pluginId: string, op: string, detail: string | number, ok = true): void {
    const entry: AuditEntry = { at: new Date().toISOString(), op, detail, ok };
    const list = audit.get(pluginId) || [];
    list.push(entry);
    while (list.length > AUDIT_LIMIT) list.shift();
    audit.set(pluginId, list);
  }

  function getAuditLog(pluginId: string): AuditEntry[] { return [...(audit.get(pluginId) || [])]; }

  async function uninstall(id: string): Promise<void> {
    const p = plugins.get(id);
    if (!p) return;
    if (p.status === 'active' && p.deactivate) { try { p.deactivate(); } catch { /* */ } }
    events.removeOwner(id);
    if (!p.builtin) {
      // The grant blob must be gone even if the native uninstall fails: a
      // stale blob would otherwise be inherited by any future plugin reusing
      // this id. Only the perms blob is removed — plugin settings stay.
      try {
        await uninstallPlugin(id);
      } finally {
        // The in-memory audit log is session-scoped and dies with it by design.
        await clearPermissions(id, setSetting);
        plugins.delete(id);
      }
      return;
    }
    plugins.delete(id);
  }

  async function refresh(): Promise<void> {
    await discover();
    await restoreState();
  }

  return {
    discover, registerBuiltin, restoreState, refresh,
    enable, disable, ensureActive, invokeHook, emit,
    subscribe: (c: string, cb: (payload: unknown) => void) => events.on(c, cb),
    getPlugins: () => [...plugins.values()],
    getPlugin: (id: string) => plugins.get(id),
    logOp, getAuditLog, uninstall,
  };
}
