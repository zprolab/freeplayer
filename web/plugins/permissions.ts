import { normalizePermissions } from '@/plugins/manifest';

const DOMAIN_LEVEL: Record<string, number> = {
  http: 1, player: 2, audio: 1, metadata: 3, settings: 3, stats: 1,
};

const LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

const METHOD_LEVEL: Record<string, Record<string, string>> = {
  http: { getJson: 'read', getBase64: 'read' },
  player: {
    getState: 'read', getTrack: 'read',
    play: 'write', pause: 'write', seek: 'write', next: 'write', previous: 'write', setVolume: 'write',
  },
  audio: { getSource: 'read' },
  metadata: {
    getTrackInfo: 'read', getLyrics: 'read', getCover: 'read',
    saveLyrics: 'write', saveCover: 'write', updateTrack: 'write', removeLyrics: 'write',
    deleteTrack: 'admin',
  },
  settings: { get: 'read', set: 'write' },
  stats: { query: 'read' },
  events: { on: 'read', off: 'read' },
};

const ALIAS_DOMAIN: Record<string, string> = { events: 'player' };

function grantedRank(granted: string[], domain: string): number {
  let max = 0;
  for (const p of granted) {
    const [d, l] = p.split(':');
    if (d !== domain) continue;
    if (l === undefined) return Infinity;
    if (!LEVEL_RANK[l!]) continue;
    if (LEVEL_RANK[l!]! > max) max = LEVEL_RANK[l!]!;
  }
  return max;
}

export function checkPermission(granted: string[], permission: string): boolean {
  const [domain, level] = permission.split(':');
  const effectiveDomain = ALIAS_DOMAIN[domain!] ?? domain!;
  if (!DOMAIN_LEVEL[effectiveDomain!] && !METHOD_LEVEL[domain!]) return false;
  if (LEVEL_RANK[level!]) return grantedRank(granted, effectiveDomain) >= LEVEL_RANK[level!]!;
  const methodLevel = METHOD_LEVEL[domain!]?.[level!];
  if (methodLevel) return grantedRank(granted, effectiveDomain) >= LEVEL_RANK[methodLevel]!;
  return granted.includes(domain!);
}

const AUTO_NAMESPACES = new Set(['pluginSettings', 'meta', 'log']);

export function createPermissionProxy<T extends object>(
  pluginId: string,
  granted: string[],
  api: T,
  onDenied: (permission: string) => void,
): T {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && AUTO_NAMESPACES.has(prop)) return Reflect.get(target, prop, receiver);
      const ns: unknown = Reflect.get(target, prop, receiver);
      if (!ns || typeof ns !== 'object') return ns;
      return new Proxy(ns, {
        get(nsTarget, method) {
          const fn: unknown = Reflect.get(nsTarget, method);
          if (typeof fn !== 'function') return fn;
          const permission = `${String(prop)}:${String(method)}`;
          if (checkPermission(granted, permission)) return fn.bind(nsTarget);
          onDenied(`${String(prop)}.${String(method)}`);
          throw new Error(`Permission denied for plugin ${pluginId}: ${String(prop)}.${String(method)}`);
        },
      });
    },
  });
}

// ── Persistent grant blob identity ───────────────────────────────────────────
//
// `plugin_perms_<id>` used to be keyed by the plugin DIRECTORY name only. A
// user plugin directory that was deleted left the blob behind, so a different
// plugin reusing the id inherited `enabled` + every grant without ever seeing
// the consent dialog. The fix is to bind the blob to the plugin's manifest
// identity: a stable hash over the identity-defining manifest fields. A blob
// whose fingerprint does not match the manifest now installed under that id is
// discarded (grants cleared, plugin forced disabled, re-consent required).
//
// Web Crypto (`crypto.subtle.digest`) is available in the page; when it is not
// (old WebKit, non-secure context, unit tests), the fingerprint degrades to
// null and blobs are treated as unverifiable — the alpha-compatible outcome is
// to require re-consent rather than to trust an unbound blob.
function sortedStrings(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set((list as unknown[]).filter((v): v is string => typeof v === 'string'))].sort();
}

function canonicalProvides(provides: unknown): Record<string, boolean> {
  if (!provides || typeof provides !== 'object') return {};
  const source = provides as Record<string, unknown>;
  const out: Record<string, boolean> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] === undefined) continue;
    // `provides` is a set of capability booleans in a validated manifest; fold
    // any truthy shape to `true` so the fingerprint only reflects capability.
    out[key] = Boolean(source[key]);
  }
  return out;
}

// Canonical (key-order independent, array-order independent) identity object.
// Exported so tests and future migrations can reason about what is bound.
export interface ManifestIdentity {
  id: unknown;
  name: unknown;
  version: unknown;
  main: unknown;
  provides: Record<string, boolean>;
  permissions: string[];
  activationEvents: string[];
}

export function manifestIdentity(manifest: unknown): ManifestIdentity | null {
  if (!manifest || typeof manifest !== 'object') return null;
  try {
    const source = manifest as Record<string, unknown>;
    return {
      id: source.id ?? null,
      name: source.name ?? null,
      version: source.version ?? null,
      main: source.main ?? null,
      provides: canonicalProvides(source.provides),
      permissions: sortedStrings(source.permissions),
      activationEvents: sortedStrings(source.activationEvents),
    };
  } catch {
    return null; // hostile manifest with throwing getters
  }
}

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

// SHA-256 hex of the canonical manifest identity, or null when the manifest or
// Web Crypto/TextEncoder is unavailable. Never throws.
export async function manifestFingerprint(manifest: unknown, cryptoImpl: unknown = globalThis.crypto): Promise<string | null> {
  const identity = manifestIdentity(manifest);
  if (!identity) return null;
  try {
    const cryptoHost = cryptoImpl as { subtle?: { digest?: unknown } } | null | undefined;
    const subtle = cryptoHost && cryptoHost.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return null;
    if (typeof TextEncoder === 'undefined') return null;
    const data = new TextEncoder().encode(JSON.stringify(identity));
    const digest = await (subtle.digest as (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>).call(subtle, 'SHA-256', data);
    return toHex(digest);
  } catch {
    return null;
  }
}

function decodedPermissions(parsed: unknown): string[] {
  const source = parsed as { granted?: unknown } | null | undefined;
  return normalizePermissions(Array.isArray(source?.granted) ? source.granted : []);
}

// `identity` is optional for backwards compatibility with callers that only
// read/write the blob verbatim (none in src/ — the registry always passes it).
// - no identity: legacy behaviour (no binding possible).
// - builtin: trusted app code, never needs re-consent; its persisted state is
//   honoured regardless of fingerprint (builtins' manifests may change between
//   releases without forcing every user through a consent flow).
// - user plugin: the stored fingerprint must exist and match the current
//   manifest. Anything else (missing fingerprint from an alpha blob, mismatch
//   from a reused id, or unverifiable crypto) discards the grants and forces
//   `enabled: false`.
/** Where a grant blob sits relative to the plugin it was written for. The
 *  manifest and the crypto implementation are only read for the identity hash;
 *  both are optional so legacy callers can read/write the blob verbatim. */
export interface PermissionsIdentity {
  manifest?: unknown;
  builtin?: boolean;
  crypto?: unknown;
}

export type GetSetting = (key: string) => Promise<unknown>;

/** The registry's persistence bridge: it stores the JSON grant blob as one
 *  settings row. The value is always a string (the blob is JSON-encoded). */
export type SetSetting = (data: { key: string; value: string }) => Promise<unknown>;

export interface PersistedPermissions {
  enabled: boolean;
  granted: string[];
}

export async function loadPermissions(pluginId: string, getSetting: GetSetting, identity: PermissionsIdentity | null = null): Promise<PersistedPermissions> {
  const raw = await getSetting(`plugin_perms_${pluginId}`);
  if (!raw) return { enabled: false, granted: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return { enabled: false, granted: [] };
  }
  if (!parsed || typeof parsed !== 'object') return { enabled: false, granted: [] };
  const blob = parsed as Record<string, unknown>;

  const granted = decodedPermissions(parsed);
  const enabled = !!blob.enabled;
  if (!identity) return { enabled, granted };

  const manifest = identity.manifest as { builtin?: unknown } | null | undefined;
  const builtin = identity.builtin === true || manifest?.builtin === true;
  if (builtin) return { enabled, granted };

  const stored = typeof blob.fingerprint === 'string' && blob.fingerprint ? blob.fingerprint : null;
  const current = await manifestFingerprint(identity.manifest, identity.crypto);
  if (!stored || !current || stored !== current) {
    return { enabled: false, granted: [] };
  }
  return { enabled, granted };
}

export async function persistPermissions(
  pluginId: string,
  perms: { enabled?: unknown; granted?: unknown },
  setSetting: SetSetting,
  identity: PermissionsIdentity | null = null,
): Promise<void> {
  const payload: { enabled: boolean; granted: string[]; fingerprint?: string } = {
    enabled: !!perms.enabled,
    granted: normalizePermissions(perms.granted),
  };
  if (identity) {
    const fingerprint = await manifestFingerprint(identity.manifest, identity.crypto);
    // `null`/absent means "no verifiable identity"; such a blob is re-granted
    // on next load (alpha compatibility) instead of being trusted.
    if (fingerprint) payload.fingerprint = fingerprint;
  }
  await setSetting({ key: `plugin_perms_${pluginId}`, value: JSON.stringify(payload) });
}

// Remove the grant blob (uninstall). Other plugin settings (`plugin.<id>.*`,
// seen flags, …) are deliberately left alone.
export async function clearPermissions(pluginId: string, setSetting: SetSetting): Promise<void> {
  await setSetting({ key: `plugin_perms_${pluginId}`, value: '' });
}

// ── Permission toggle flow (shared by the plugin page UI) ────────────────────

/** The subset of a plugin record the permission flow reads. The registry's
 *  record is structurally assignable; the page keeps passing its own view. */
export interface PermissionPluginView {
  id?: string;
  status?: string;
  builtin?: boolean;
  perms?: { enabled?: unknown; granted?: unknown } | null;
  manifest?: { permissions?: unknown; provides?: unknown } | null;
  [field: string]: unknown;
}

// A plugin is 'on' when it was enabled (persisted flag) or is running. Used so
// a grant edit on a running plugin is applied live instead of re-consented.
export function isPluginEnabled(plugin: PermissionPluginView | null | undefined): boolean {
  return !!(
    plugin
    && (plugin.perms?.enabled
      || plugin.status === 'enabled'
      || plugin.status === 'active')
  );
}

// First enable of a plugin: no grant was ever stored for it.
export function isNeverEnabled(plugin: PermissionPluginView | null | undefined): boolean {
  const granted = plugin?.perms?.granted as { length?: unknown } | null | undefined;
  return !plugin?.perms?.enabled && ((granted?.length as number | undefined) ?? 0) === 0;
}

// Default grants shown in the first-time consent dialog: read-level grants
// only. http is deliberately NOT pre-checked — an http grant can reach
// external services, so the user should opt in explicitly after reviewing what
// the plugin is for. Providers additionally need metadata:write — the host
// persists their hook results on their behalf, so the write grant is required
// for them to function.
export function consentDefaults(plugin: PermissionPluginView | null | undefined): string[] {
  const declared = plugin?.manifest?.permissions;
  const permissions: string[] = Array.isArray(declared) ? (declared as string[]) : [];
  const defaults = permissions.filter((p) => p.endsWith(':read'));
  const provides = (plugin?.manifest?.provides || {}) as { lyrics?: unknown; cover?: unknown };
  if ((provides.lyrics || provides.cover)
    && permissions.includes('metadata:write')
    && !defaults.includes('metadata:write')) {
    defaults.push('metadata:write');
  }
  // Built-in providers ship with the app and are integrity-bound by the build,
  // but their http permission has no `:read` suffix, so the generic rule above
  // would leave the default lyrics/cover/metadata backends offline after the
  // first consent click. Pre-grant it for built-ins only; third-party plugins
  // keep http unchecked.
  if (plugin?.builtin === true && permissions.includes('http') && !defaults.includes('http')) {
    defaults.push('http');
  }
  return defaults;
}

// Grant-list update for one permission checkbox, including the read/write
// implications the page used to apply inline.
export function nextGrantSet(granted: string[], perm: string, on: boolean): string[] {
  const [domain, level] = String(perm).split(':');
  let next = on
    ? [...granted, perm]
    : granted.filter((x: string) => x !== perm);
  if (on && level === 'write' && !next.includes(`${domain}:read`)) next = [...next, `${domain}:read`];
  if (!on && level === 'read') next = next.filter((x: string) => x !== `${domain}:write`);
  return next;
}

// Decide what a permission-checkbox change means. On a DISABLED plugin a grant
// edit must NEVER persist `enabled: true` on its own: it routes through the
// normal enable path (consent dialog on first enable, plain re-enable
// afterwards — exactly what the plugin's Enable switch does).
/** What a checkbox change means: apply live (`apply`), open first-time consent
 *  (`consent`), or re-enable through the normal path (`enable`). */
export type GrantChangeAction = 'apply' | 'consent' | 'enable';

export function planGrantChange(
  plugin: PermissionPluginView | null | undefined,
  perm: string,
  on: boolean,
): { action: GrantChangeAction; grants: string[] } {
  const declared = plugin?.perms?.granted;
  const granted: string[] = Array.isArray(declared) ? (declared as string[]) : [];
  const grants = nextGrantSet(granted, perm, on);
  if (isPluginEnabled(plugin)) return { action: 'apply', grants };
  if (isNeverEnabled(plugin)) {
    return { action: 'consent', grants };
  }
  return { action: 'enable', grants };
}

// Transport-agnostic controller for the plugin page. Side effects are injected
// so the exact flows (and the absence of a silent enable) are unit-testable
// without a DOM renderer.
export interface PermissionFlowDeps {
  // Method syntax (bivariant parameters) so the page's structurally-typed
  // record and the registry's richer record both satisfy the flow.
  enable(id: string, grants: string[]): Promise<void>;
  disable(id: string): Promise<void>;
  requestConsent(plugin: PermissionPluginView, grants: string[]): void;
}

export interface PermissionFlow {
  toggleEnabled(plugin: PermissionPluginView, enabled: boolean): Promise<void>;
  toggleGrant(plugin: PermissionPluginView, perm: string, on: boolean): Promise<void>;
  confirmConsent(plugin: PermissionPluginView, grants: string[]): Promise<void>;
}

export function createPermissionFlow({ enable, disable, requestConsent }: PermissionFlowDeps): PermissionFlow {
  return {
    async toggleEnabled(plugin: PermissionPluginView, enabled: boolean) {
      if (!enabled) {
        await disable(plugin.id as string);
        return;
      }
      if (isNeverEnabled(plugin)) {
        requestConsent(plugin, consentDefaults(plugin));
        return;
      }
      // Re-enable with the grants remembered from the previous consent.
      await enable(plugin.id as string, plugin.perms!.granted as string[]);
    },

    async toggleGrant(plugin: PermissionPluginView, perm: string, on: boolean) {
      const plan = planGrantChange(plugin, perm, on);
      if (plan.action === 'apply' || plan.action === 'enable') {
        await enable(plugin.id as string, plan.grants);
        return;
      }
      // 'consent': opening the dialog is not a grant. Nothing is persisted
      // unless the user confirms; cancel leaves the checkbox unchanged.
      requestConsent(plugin, plan.grants);
    },

    async confirmConsent(plugin: PermissionPluginView, grants: string[]) {
      await enable(plugin.id as string, grants);
    },
  };
}
