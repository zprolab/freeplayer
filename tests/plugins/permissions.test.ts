import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  checkPermission, createPermissionProxy, loadPermissions, persistPermissions, clearPermissions,
  manifestIdentity, manifestFingerprint, createPermissionFlow, planGrantChange, nextGrantSet,
  isNeverEnabled, isPluginEnabled, consentDefaults,
} from '../../web/plugins/permissions';

// Deterministic fake Web Crypto: the fingerprint only has to be stable, and
// mocking it keeps these tests independent of the host's crypto implementation.
function installCryptoMock() {
  const digest = vi.fn(async (_algorithm, data) => {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    let h = 2166136261 >>> 0;
    for (const b of bytes) {
      h ^= b;
      h = Math.imul(h, 16777619) >>> 0;
    }
    const out = new Uint8Array(32);
    let x = h >>> 0;
    for (let i = 0; i < 32; i++) {
      x ^= x << 13; x >>>= 0;
      x ^= x >>> 17; x ^= x << 5; x >>>= 0;
      out[i] = x & 0xff;
    }
    return out.buffer;
  });
  vi.stubGlobal('crypto', { subtle: { digest } });
  return digest;
}

function makeStore() {
  const store: Record<string, string> = {};
  return {
    store,
    getSetting: vi.fn(async (k) => store[k] ?? null),
    setSetting: vi.fn(async ({ key, value }) => { store[key] = value; }),
  };
}

const MANIFEST = (over = {}) => ({
  id: 'p1', name: 'P1', version: '1.0.0', main: 'main.js',
  provides: {}, permissions: ['http'], activationEvents: [],
  ...over,
});

describe('checkPermission', () => {
  it('grants an exact match', () => {
    expect(checkPermission(['http'], 'http')).toBe(true);
  });
  it('denies unlisted permissions', () => {
    expect(checkPermission(['http'], 'player:read')).toBe(false);
  });
  it('grants domain read when write was granted', () => {
    expect(checkPermission(['metadata:write'], 'metadata:read')).toBe(true);
  });
  it('grants domain read when admin was granted', () => {
    expect(checkPermission(['metadata:admin'], 'metadata:write')).toBe(true);
    expect(checkPermission(['metadata:admin'], 'metadata:read')).toBe(true);
  });
  it('denies nothing-granted', () => {
    expect(checkPermission([], 'http')).toBe(false);
  });
  it('gates stats.query on stats:read', () => {
    expect(checkPermission(['stats:read'], 'stats:query')).toBe(true);
    expect(checkPermission([], 'stats:query')).toBe(false);
  });
  it('maps methods to levels: metadata:write grants saveLyrics', () => {
    expect(checkPermission(['metadata:write'], 'metadata:saveLyrics')).toBe(true);
  });
  it('requires admin for deleteTrack', () => {
    expect(checkPermission(['metadata:write'], 'metadata:deleteTrack')).toBe(false);
    expect(checkPermission(['metadata:admin'], 'metadata:deleteTrack')).toBe(true);
  });
  it('requires write for player control', () => {
    expect(checkPermission(['player:read'], 'player:play')).toBe(false);
    expect(checkPermission(['player:write'], 'player:play')).toBe(true);
  });
  it('bare domain grant passes any method of the domain', () => {
    expect(checkPermission(['http'], 'http:getJson')).toBe(true);
    expect(checkPermission(['http'], 'http:getBase64')).toBe(true);
  });
  it('events methods are judged against the player domain', () => {
    expect(checkPermission(['player:read'], 'events:on')).toBe(true);
    expect(checkPermission(['player:read'], 'events:off')).toBe(true);
    expect(checkPermission([], 'events:on')).toBe(false);
  });
});

describe('createPermissionProxy', () => {
  it('routes allowed keys through and throws on denied', () => {
    const onDenied = vi.fn();
    const inner = { http: { getJson: () => 'ok' }, metadata: { deleteTrack: () => 'bad' } };
    const proxied = createPermissionProxy('p1', ['http'], inner, onDenied);
    expect(proxied.http.getJson()).toBe('ok');
    expect(() => proxied.metadata.deleteTrack()).toThrow('Permission denied');
    expect(onDenied).toHaveBeenCalledWith('metadata.deleteTrack');
  });
  it('reports pluginId in the error', () => {
    const inner = { a: { b: () => {} } };
    const proxied = createPermissionProxy('p1', [], inner, () => {});
    try { proxied.a.b(); expect.unreachable(); } catch (e) { expect(String(e)).toContain('p1'); }
  });
  it('maps method-level grants through the proxy', () => {
    const onDenied = vi.fn();
    const inner = { metadata: { saveLyrics: () => 'saved', deleteTrack: () => 'deleted' } };
    const proxied = createPermissionProxy('p1', ['metadata:write'], inner, onDenied);
    expect(proxied.metadata.saveLyrics()).toBe('saved');
    expect(() => proxied.metadata.deleteTrack()).toThrow('Permission denied');
    expect(onDenied).toHaveBeenCalledWith('metadata.deleteTrack');
  });
  it('passes through non-function leaves and non-plugin namespaces', () => {
    const inner = { meta: { info: 'x' }, pluginSettings: { get: () => 'mine' } };
    const proxied = createPermissionProxy('p1', [], inner, () => {});
    expect(proxied.meta.info).toBe('x');
    expect(proxied.pluginSettings.get()).toBe('mine');
  });
});

describe('persistence', () => {
  it('round-trips enabled + granted through settings', async () => {
    const { store, getSetting, setSetting } = makeStore();
    await persistPermissions('p1', { enabled: true, granted: ['http'] }, setSetting);
    const loaded = await loadPermissions('p1', getSetting);
    expect(loaded).toEqual({ enabled: true, granted: ['http'] });
    expect(store.plugin_perms_p1).toBeTruthy();
  });
  it('defaults to disabled with no grants', async () => {
    const { getSetting } = makeStore();
    expect(await loadPermissions('p1', getSetting)).toEqual({ enabled: false, granted: [] });
  });
  it('clears the blob on demand (uninstall)', async () => {
    const { store, setSetting } = makeStore();
    store.plugin_perms_p1 = JSON.stringify({ enabled: true, granted: ['http'] });
    await clearPermissions('p1', setSetting);
    expect(setSetting).toHaveBeenCalledWith({ key: 'plugin_perms_p1', value: '' });
    expect(store.plugin_perms_p1).toBe('');
    expect(await loadPermissions('p1', vi.fn(async () => store.plugin_perms_p1 || null)))
      .toEqual({ enabled: false, granted: [] });
  });
});

describe('manifest identity fingerprint', () => {
  beforeEach(() => installCryptoMock());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds a canonical identity independent of object/array order', () => {
    const a = MANIFEST({
      provides: { lyrics: true, cover: true },
      permissions: ['metadata:write', 'http'],
      activationEvents: ['lyrics:fetch', 'cover:fetch'],
    });
    const b = MANIFEST({
      activationEvents: ['cover:fetch', 'lyrics:fetch'],
      permissions: ['http', 'metadata:write'],
      provides: { cover: true, lyrics: true },
    });
    expect(manifestIdentity(a)!.provides).toEqual(manifestIdentity(b)!.provides);
    expect(manifestIdentity(a)!.permissions).toEqual(manifestIdentity(b)!.permissions);
    expect(manifestIdentity(a)!.activationEvents).toEqual(manifestIdentity(b)!.activationEvents);
  });

  it('returns a stable 64-char hex SHA-256 fingerprint', async () => {
    const fp = await manifestFingerprint(MANIFEST());
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(await manifestFingerprint(MANIFEST())).toBe(fp);
    // Any identity-defining field changing changes the fingerprint.
    expect(await manifestFingerprint(MANIFEST({ version: '1.0.1' }))).not.toBe(fp);
    expect(await manifestFingerprint(MANIFEST({ main: 'other.js' }))).not.toBe(fp);
    expect(await manifestFingerprint(MANIFEST({ permissions: ['http', 'player:read'] }))).not.toBe(fp);
  });

  it('tolerates missing crypto / manifest by returning null', async () => {
    vi.stubGlobal('crypto', undefined);
    expect(await manifestFingerprint(MANIFEST())).toBeNull();
    expect(await manifestFingerprint(null)).toBeNull();
  });

  it('persists the fingerprint in the grant blob', async () => {
    const { store, setSetting } = makeStore();
    await persistPermissions('p1', { enabled: true, granted: ['http'] }, setSetting, { manifest: MANIFEST() });
    const blob = JSON.parse(store.plugin_perms_p1);
    expect(blob.fingerprint).toBe(await manifestFingerprint(MANIFEST()));
  });

  it('restores enabled + grants when the fingerprint matches', async () => {
    const { getSetting, setSetting } = makeStore();
    await persistPermissions('p1', { enabled: true, granted: ['http'] }, setSetting, { manifest: MANIFEST() });
    expect(await loadPermissions('p1', getSetting, { manifest: MANIFEST(), builtin: false }))
      .toEqual({ enabled: true, granted: ['http'] });
  });

  it('discards grants and forces disabled when the fingerprint differs', async () => {
    const { store, getSetting } = makeStore();
    store.plugin_perms_p1 = JSON.stringify({ enabled: true, granted: ['http'], fingerprint: 'f'.repeat(64) });
    expect(await loadPermissions('p1', getSetting, { manifest: MANIFEST(), builtin: false }))
      .toEqual({ enabled: false, granted: [] });
  });

  it('a different plugin reusing the id inherits nothing', async () => {
    const { getSetting, setSetting } = makeStore();
    // Plugin A was enabled and consented under id p1.
    await persistPermissions('p1', { enabled: true, granted: ['http', 'metadata:write'] }, setSetting, {
      manifest: MANIFEST({ name: 'Plugin A', version: '1.0.0' }),
    });
    // A different plugin B reuses the id after A's directory was deleted.
    const reused = MANIFEST({ name: 'Plugin B', version: '2.0.0', main: 'index.js' });
    expect(await loadPermissions('p1', getSetting, { manifest: reused, builtin: false }))
      .toEqual({ enabled: false, granted: [] });
  });

  it('treats alpha blobs without a fingerprint as untrusted (re-consent)', async () => {
    const { store, getSetting } = makeStore();
    store.plugin_perms_p1 = JSON.stringify({ enabled: true, granted: ['http'] });
    expect(await loadPermissions('p1', getSetting, { manifest: MANIFEST(), builtin: false }))
      .toEqual({ enabled: false, granted: [] });
  });

  it('treats unverifiable crypto as untrusted instead of trusting the blob', async () => {
    const { store, getSetting } = makeStore();
    store.plugin_perms_p1 = JSON.stringify({ enabled: true, granted: ['http'], fingerprint: 'a'.repeat(64) });
    vi.stubGlobal('crypto', undefined);
    expect(await loadPermissions('p1', getSetting, { manifest: MANIFEST(), builtin: false }))
      .toEqual({ enabled: false, granted: [] });
  });

  it('does not require a fingerprint for built-in plugins', async () => {
    const { store, getSetting } = makeStore();
    store.plugin_perms_bb = JSON.stringify({ enabled: true, granted: ['http'] });
    expect(await loadPermissions('bb', getSetting, { manifest: MANIFEST({ id: 'bb' }), builtin: true }))
      .toEqual({ enabled: true, granted: ['http'] });
    // Even a fingerprint from a different builtin version is ignored.
    store.plugin_perms_bb = JSON.stringify({ enabled: true, granted: ['http'], fingerprint: 'b'.repeat(64) });
    expect(await loadPermissions('bb', getSetting, { manifest: MANIFEST({ id: 'bb', version: '9.9.9' }), builtin: true }))
      .toEqual({ enabled: true, granted: ['http'] });
  });
});

describe('permission toggle flow', () => {
  const makePlugin = (over = {}) => ({
    id: 'p1',
    status: 'disabled',
    builtin: false,
    perms: { enabled: false, granted: [] },
    manifest: { permissions: ['http', 'player:read', 'metadata:write'], provides: { lyrics: true } },
    ...over,
  });

  const makeFlow = () => {
    const enable = vi.fn(async () => {});
    const disable = vi.fn(async () => {});
    const requestConsent = vi.fn();
    const flow = createPermissionFlow({ enable, disable, requestConsent });
    return { flow, enable, disable, requestConsent };
  };

  it('classifies a disabled plugin grant edit as consent, never a live persist', () => {
    const plan = planGrantChange(makePlugin(), 'http', true);
    expect(plan.action).toBe('consent');
    expect(plan.grants).toEqual(['http']);
  });

  it('a plugin that was enabled before re-enables through the normal enable path', () => {
    const plugin = makePlugin({ perms: { enabled: false, granted: ['http'] } });
    expect(planGrantChange(plugin, 'http', true).action).toBe('enable');
  });

  it('an enabled plugin applies grant edits live', () => {
    const plugin = makePlugin({ status: 'active', perms: { enabled: true, granted: ['http'] } });
    expect(planGrantChange(plugin, 'http', true).action).toBe('apply');
  });

  it('nextGrantSet includes the implied read grant (and drops write with read)', () => {
    expect(nextGrantSet([], 'metadata:write', true)).toEqual(['metadata:write', 'metadata:read']);
    expect(nextGrantSet(['metadata:write', 'metadata:read'], 'metadata:read', false)).toEqual([]);
  });

  it('ticking a permission on a never-enabled plugin opens consent without enabling', async () => {
    const { flow, enable, requestConsent } = makeFlow();
    const plugin = makePlugin();
    await flow.toggleGrant(plugin, 'http', true);
    expect(enable).not.toHaveBeenCalled();
    expect(requestConsent).toHaveBeenCalledWith(plugin, ['http']);
  });

  it('confirming the consent dialog is what enables and persists the grants', async () => {
    const { flow, enable, requestConsent } = makeFlow();
    const plugin = makePlugin();
    await flow.toggleGrant(plugin, 'player:read', true);
    const confirmed = requestConsent.mock.calls[0][1];
    await flow.confirmConsent(plugin, confirmed);
    expect(enable).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledWith('p1', ['player:read']);
  });

  it('a previously-consented disabled plugin re-enables with the edited grants', async () => {
    const { flow, enable, requestConsent } = makeFlow();
    const plugin = makePlugin({ perms: { enabled: false, granted: ['http'] } });
    await flow.toggleGrant(plugin, 'player:read', true);
    expect(requestConsent).not.toHaveBeenCalled();
    expect(enable).toHaveBeenCalledWith('p1', ['http', 'player:read']);
  });

  it('an enabled plugin applies grant edits live (no consent dialog)', async () => {
    const { flow, enable, requestConsent } = makeFlow();
    const plugin = makePlugin({ status: 'enabled', perms: { enabled: true, granted: ['http'] } });
    await flow.toggleGrant(plugin, 'http', false);
    expect(requestConsent).not.toHaveBeenCalled();
    expect(enable).toHaveBeenCalledWith('p1', []);
  });

  it('the Enable switch opens consent on first enable instead of enabling', async () => {
    const { flow, enable, requestConsent } = makeFlow();
    const plugin = makePlugin();
    await flow.toggleEnabled(plugin, true);
    expect(enable).not.toHaveBeenCalled();
    // Defaults: read-level grants, plus metadata:write for providers.
    expect(requestConsent).toHaveBeenCalledWith(plugin, ['player:read', 'metadata:write']);
  });

  it('the Enable switch disables without enabling', async () => {
    const { flow, enable, disable } = makeFlow();
    await flow.toggleEnabled(makePlugin({ status: 'active', perms: { enabled: true, granted: ['http'] } }), false);
    expect(disable).toHaveBeenCalledWith('p1');
    expect(enable).not.toHaveBeenCalled();
  });

  it('isNeverEnabled / isPluginEnabled agree with the UI predicates', () => {
    expect(isNeverEnabled(makePlugin())).toBe(true);
    expect(isNeverEnabled(makePlugin({ perms: { enabled: false, granted: ['http'] } }))).toBe(false);
    expect(isPluginEnabled(makePlugin())).toBe(false);
    expect(isPluginEnabled(makePlugin({ status: 'active' }))).toBe(true);
    expect(consentDefaults(makePlugin())).toEqual(['player:read', 'metadata:write']);
  });
});

describe('consentDefaults: built-in providers can reach the network after consent', () => {
  it('pre-grants http for a built-in provider (their http permission has no :read suffix)', () => {
    const builtin = {
      id: 'lrclib-lyrics',
      builtin: true,
      manifest: { permissions: ['http', 'metadata:write'], provides: { lyrics: true } },
    };
    expect(consentDefaults(builtin)).toContain('http');
    expect(consentDefaults(builtin)).toContain('metadata:write');
  });

  it('keeps http unchecked for a third-party plugin', () => {
    const thirdParty = {
      id: 'user-plugin',
      builtin: false,
      manifest: { permissions: ['http'], provides: { lyrics: true } },
    };
    expect(consentDefaults(thirdParty)).not.toContain('http');
  });
});
