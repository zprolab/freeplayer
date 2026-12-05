import { normalizePermissions } from '@/plugins/manifest.js';

const DOMAIN_LEVEL = {
  http: 1, player: 2, audio: 1, metadata: 3, settings: 3, stats: 1,
};

const LEVEL_RANK = { read: 1, write: 2, admin: 3 };

const METHOD_LEVEL = {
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

const ALIAS_DOMAIN = { events: 'player' };

function grantedRank(granted, domain) {
  let max = 0;
  for (const p of granted) {
    const [d, l] = p.split(':');
    if (d !== domain) continue;
    if (l === undefined) return Infinity;
    if (!LEVEL_RANK[l]) continue;
    if (LEVEL_RANK[l] > max) max = LEVEL_RANK[l];
  }
  return max;
}

export function checkPermission(granted, permission) {
  const [domain, level] = permission.split(':');
  const effectiveDomain = ALIAS_DOMAIN[domain] || domain;
  if (!DOMAIN_LEVEL[effectiveDomain] && !METHOD_LEVEL[domain]) return false;
  if (LEVEL_RANK[level]) return grantedRank(granted, effectiveDomain) >= LEVEL_RANK[level];
  const methodLevel = METHOD_LEVEL[domain]?.[level];
  if (methodLevel) return grantedRank(granted, effectiveDomain) >= LEVEL_RANK[methodLevel];
  return granted.includes(domain);
}

const AUTO_NAMESPACES = new Set(['pluginSettings', 'meta', 'log']);

export function createPermissionProxy(pluginId, granted, api, onDenied) {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (AUTO_NAMESPACES.has(prop)) return Reflect.get(target, prop, receiver);
      const ns = Reflect.get(target, prop, receiver);
      if (!ns || typeof ns !== 'object') return ns;
      return new Proxy(ns, {
        get(nsTarget, method) {
          const fn = Reflect.get(nsTarget, method);
          if (typeof fn !== 'function') return fn;
          const permission = `${prop}:${String(method)}`;
          if (checkPermission(granted, permission)) return fn.bind(nsTarget);
          onDenied(`${prop}.${String(method)}`);
          throw new Error(`Permission denied for plugin ${pluginId}: ${prop}.${String(method)}`);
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
function sortedStrings(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((v) => typeof v === 'string'))].sort();
}

function canonicalProvides(provides) {
  if (!provides || typeof provides !== 'object') return {};
  const out = {};
  for (const key of Object.keys(provides).sort()) {
    if (provides[key] === undefined) continue;
    // `provides` is a set of capability booleans in a validated manifest; fold
    // any truthy shape to `true` so the fingerprint only reflects capability.
    out[key] = Boolean(provides[key]);
  }
  return out;
}

// Canonical (key-order independent, array-order independent) identity object.
// Exported so tests and future migrations can reason about what is bound.
export function manifestIdentity(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  try {
    return {
      id: manifest.id ?? null,
      name: manifest.name ?? null,
      version: manifest.version ?? null,
      main: manifest.main ?? null,
      provides: canonicalProvides(manifest.provides),
      permissions: sortedStrings(manifest.permissions),
      activationEvents: sortedStrings(manifest.activationEvents),
    };
  } catch {
    return null; // hostile manifest with throwing getters
  }
}

function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

// SHA-256 hex of the canonical manifest identity, or null when the manifest or
// Web Crypto/TextEncoder is unavailable. Never throws.
export async function manifestFingerprint(manifest, cryptoImpl = globalThis.crypto) {
  const identity = manifestIdentity(manifest);
  if (!identity) return null;
  try {
    const subtle = cryptoImpl && cryptoImpl.subtle;
    if (!subtle || typeof subtle.digest !== 'function') return null;
    if (typeof TextEncoder === 'undefined') return null;
    const data = new TextEncoder().encode(JSON.stringify(identity));
    const digest = await subtle.digest('SHA-256', data);
    return toHex(digest);
  } catch {
    return null;
  }
}

function decodedPermissions(parsed) {
  return normalizePermissions(Array.isArray(parsed?.granted) ? parsed.granted : []);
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
export async function loadPermissions(pluginId, getSetting, identity = null) {
  const raw = await getSetting(`plugin_perms_${pluginId}`);
  if (!raw) return { enabled: false, granted: [] };
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return { enabled: false, granted: [] };
  }
  if (!parsed || typeof parsed !== 'object') return { enabled: false, granted: [] };

  const granted = decodedPermissions(parsed);
  const enabled = !!parsed.enabled;
  if (!identity) return { enabled, granted };

  const builtin = identity.builtin === true || identity.manifest?.builtin === true;
  if (builtin) return { enabled, granted };

  const stored = typeof parsed.fingerprint === 'string' && parsed.fingerprint ? parsed.fingerprint : null;
  const current = await manifestFingerprint(identity.manifest, identity.crypto);
  if (!stored || !current || stored !== current) {
    return { enabled: false, granted: [] };
  }
  return { enabled, granted };
}

export async function persistPermissions(pluginId, perms, setSetting, identity = null) {
  const payload = {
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
export async function clearPermissions(pluginId, setSetting) {
  await setSetting({ key: `plugin_perms_${pluginId}`, value: '' });
}

// ── Permission toggle flow (shared by the plugin page UI) ────────────────────

// A plugin is 'on' when it was enabled (persisted flag) or is running. Used so
// a grant edit on a running plugin is applied live instead of re-consented.
export function isPluginEnabled(plugin) {
  return !!(
    plugin
    && (plugin.perms?.enabled
      || plugin.status === 'enabled'
      || plugin.status === 'active')
  );
}

// First enable of a plugin: no grant was ever stored for it.
export function isNeverEnabled(plugin) {
  return !plugin?.perms?.enabled && (plugin?.perms?.granted?.length ?? 0) === 0;
}

// Default grants shown in the first-time consent dialog: read-level grants
// only. http is deliberately NOT pre-checked — an http grant can reach
// external services, so the user should opt in explicitly after reviewing what
// the plugin is for. Providers additionally need metadata:write — the host
// persists their hook results on their behalf, so the write grant is required
// for them to function.
export function consentDefaults(plugin) {
  const permissions = Array.isArray(plugin?.manifest?.permissions) ? plugin.manifest.permissions : [];
  const defaults = permissions.filter((p) => p.endsWith(':read'));
  const provides = plugin?.manifest?.provides || {};
  if ((provides.lyrics || provides.cover)
    && permissions.includes('metadata:write')
    && !defaults.includes('metadata:write')) {
    defaults.push('metadata:write');
  }
  return defaults;
}

// Grant-list update for one permission checkbox, including the read/write
// implications the page used to apply inline.
export function nextGrantSet(granted, perm, on) {
  const [domain, level] = String(perm).split(':');
  let next = on
    ? [...granted, perm]
    : granted.filter((x) => x !== perm);
  if (on && level === 'write' && !next.includes(`${domain}:read`)) next = [...next, `${domain}:read`];
  if (!on && level === 'read') next = next.filter((x) => x !== `${domain}:write`);
  return next;
}

// Decide what a permission-checkbox change means. On a DISABLED plugin a grant
// edit must NEVER persist `enabled: true` on its own: it routes through the
// normal enable path (consent dialog on first enable, plain re-enable
// afterwards — exactly what the plugin's Enable switch does).
export function planGrantChange(plugin, perm, on) {
  const granted = Array.isArray(plugin?.perms?.granted) ? plugin.perms.granted : [];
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
export function createPermissionFlow({ enable, disable, requestConsent }) {
  return {
    async toggleEnabled(plugin, enabled) {
      if (!enabled) {
        await disable(plugin.id);
        return;
      }
      if (isNeverEnabled(plugin)) {
        requestConsent(plugin, consentDefaults(plugin));
        return;
      }
      // Re-enable with the grants remembered from the previous consent.
      await enable(plugin.id, plugin.perms.granted);
    },

    async toggleGrant(plugin, perm, on) {
      const plan = planGrantChange(plugin, perm, on);
      if (plan.action === 'apply' || plan.action === 'enable') {
        await enable(plugin.id, plan.grants);
        return;
      }
      // 'consent': opening the dialog is not a grant. Nothing is persisted
      // unless the user confirms; cancel leaves the checkbox unchanged.
      requestConsent(plugin, plan.grants);
    },

    async confirmConsent(plugin, grants) {
      await enable(plugin.id, grants);
    },
  };
}
