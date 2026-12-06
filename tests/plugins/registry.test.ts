import { describe, it, expect, vi } from 'vitest';
import { createRegistry } from '../../web/plugins/registry';
import { wrapApi } from '../../web/plugins/api';
import { createPermissionFlow, manifestFingerprint } from '../../web/plugins/permissions';

// Helper builds manifests that actually pass validateManifest: provides.*
// implies the matching activation event and the metadata:write permission
// (the real validator enforces both).
interface TestManifest {
  id: string;
  name: string;
  version: string;
  main: string;
  apiVersion: number;
  description: string;
  author: string;
  homepage: string;
  permissions: string[];
  activationEvents: string[];
  provides: Record<string, boolean>;
  settings: { key: string; type: string }[];
}

const MANIFEST = (id: string, extra: Partial<TestManifest> = {}): TestManifest => {
  const provides: Record<string, boolean> = extra.provides || {};
  const perms: string[] = extra.permissions || ['http'];
  const needsWrite = provides.lyrics || provides.cover || provides.metadata;
  const permissions = needsWrite && !perms.includes('metadata:write') ? [...perms, 'metadata:write'] : perms;
  const events: string[] = [];
  if (provides.lyrics) events.push('lyrics:fetch');
  if (provides.cover) events.push('cover:fetch');
  if (provides.metadata) events.push('metadata:fetch');
  return {
    id, name: id, version: '1.0.0', main: 'main.js',
    apiVersion: 1, description: '', author: '', homepage: '',
    permissions, activationEvents: [...events, ...(extra.activationEvents || [])],
    provides, settings: [], ...extra,
  };
};

type LoaderEntry = { granted?: string[] };

function makeRegistry(over = {}) {
  const state: Record<string, string> = {};
  const loader = {
    activate: vi.fn(async (_id: string, _entry: LoaderEntry) => ({
      hooks: {} as Record<string, unknown>,
      deactivate: vi.fn(),
    })),
  };
  const deps = {
    listPlugins: vi.fn(async (): Promise<unknown[]> => []),
    readFile: vi.fn(async () => null),
    loader,
    log: vi.fn(),
    getSetting: vi.fn(async (k) => state[k] ?? null),
    setSetting: vi.fn(async ({ key, value }) => { state[key] = value; }),
    uninstallPlugin: vi.fn(async () => {}),
    ...over,
  };
  return { registry: createRegistry(deps), deps, state };
}

describe('createRegistry', () => {
  it('discovers and validates plugins, flagging incompatibles', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'good', manifestRaw: MANIFEST('good'), builtin: false },
      { id: 'old', manifestRaw: MANIFEST('old', { apiVersion: 2 }), builtin: false },
    ]);
    await registry.discover();
    const byId = Object.fromEntries(registry.getPlugins().map((p) => [p.id, p]));
    expect(byId.good.status).toBe('disabled');
    expect(byId.old.status).toBe('incompatible');
  });
  it('a user directory cannot replace a builtin id', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'x', manifestRaw: MANIFEST('x'), builtin: false }]);
    registry.registerBuiltin({ id: 'x', manifestRaw: MANIFEST('x', { version: '9.9.9' }), builtin: true });
    await registry.discover();
    const p = registry.getPlugin('x')!;
    // The builtin keeps its identity and permissions; the impostor is ignored.
    expect(p.builtin).toBe(true);
    expect(p.manifest.version).toBe('9.9.9');
    expect(deps.log).toHaveBeenCalledWith('x', 'warn', expect.stringMatching(/reserved/));
  });
  it('builtin module is forwarded to the loader for direct import', async () => {
    const { registry, deps } = makeRegistry();
    const module = { activate: vi.fn(() => ({})) };
    deps.listPlugins.mockResolvedValue([]);
    registry.registerBuiltin({ id: 'bb', manifestRaw: MANIFEST('bb'), builtin: true, module });
    await registry.discover();
    await registry.enable('bb', ['http']);
    deps.loader.activate.mockResolvedValue({ hooks: {}, deactivate: vi.fn() });
    await registry.ensureActive('bb');
    expect(deps.loader.activate).toHaveBeenCalledWith('bb', expect.objectContaining({ builtin: true, module }));
  });
  it('enable persists permissions and does not activate', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: true }]);
    await registry.discover();
    await registry.enable('pp', ['http']);
    expect(deps.loader.activate).not.toHaveBeenCalled();
    expect(registry.getPlugin('pp')!.status).toBe('enabled');
    expect(registry.getPlugin('pp')!.perms.granted).toContain('http');
  });
  it('passes the user-granted permission list to the loader at activation', async () => {
    const { registry, deps } = makeRegistry();
    // manifest requests metadata:write, but the user only granted http
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { permissions: ['http', 'metadata:write'] }), builtin: true }]);
    await registry.discover();
    await registry.enable('pp', ['http']);
    await registry.ensureActive('pp');
    expect(deps.loader.activate).toHaveBeenCalledWith('pp', expect.objectContaining({ granted: ['http'] }));
  });
  it('invokeHook gates the plugin api on granted permissions, not the manifest', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { permissions: ['http', 'metadata:write'], provides: { lyrics: true } }), builtin: true }]);
    let capturedApi;
    // loader mock mirrors the real loader contract: wrap the api with entry.granted
    deps.loader.activate.mockImplementation(async (id, entry) => {
      capturedApi = wrapApi(id, entry.granted!, {
        http: { getJson: () => 'json-ok' },
        metadata: { saveLyrics: () => 'saved' },
      }, () => {});
      return { hooks: { fetchLyrics: async () => 'lrc' }, deactivate: vi.fn() };
    });
    await registry.discover();
    await registry.enable('pp', ['http']); // user grants only http despite the manifest request
    const res = await registry.invokeHook('pp', 'fetchLyrics', {});
    expect(res).toBe('lrc');
    expect(capturedApi.http.getJson()).toBe('json-ok');
    expect(() => capturedApi.metadata.saveLyrics(1, 'x')).toThrow(/Permission denied/);
  });
  it('invokeHook success writes an ok audit entry', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    deps.loader.activate.mockResolvedValue({ hooks: { fetchLyrics: vi.fn(async () => 'lrc') }, deactivate: vi.fn() });
    await registry.discover();
    await registry.enable('pp', ['http']);
    await registry.invokeHook('pp', 'fetchLyrics', {});
    const log = registry.getAuditLog('pp');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ op: 'hook:fetchLyrics', detail: 'ok', ok: true });
  });
  it('invokeHook lazily activates then calls the hook', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    deps.loader.activate.mockResolvedValue({ hooks: { fetchLyrics: vi.fn(async () => ({ content: 'lrc' })) }, deactivate: vi.fn() });
    await registry.discover();
    await registry.enable('pp', ['http']);
    const res = await registry.invokeHook('pp', 'fetchLyrics', { title: 'Sun' });
    expect(res).toEqual({ content: 'lrc' });
    expect(registry.getPlugin('pp')!.status).toBe('active');
  });
  it('disable calls deactivate and returns to disabled', async () => {
    const { registry, deps } = makeRegistry();
    const deactivate = vi.fn();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    deps.loader.activate.mockResolvedValue({ hooks: { fetchLyrics: vi.fn() }, deactivate });
    await registry.discover();
    await registry.enable('pp', ['http']);
    await registry.invokeHook('pp', 'fetchLyrics', {});
    await registry.disable('pp');
    expect(deactivate).toHaveBeenCalled();
    expect(registry.getPlugin('pp')!.status).toBe('disabled');
  });
  it('invokeHook failures set lastError, audit the failure and reject', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    deps.loader.activate.mockResolvedValue({ hooks: { fetchLyrics: vi.fn(async () => { throw new Error('boom'); }) }, deactivate: vi.fn() });
    await registry.discover();
    await registry.enable('pp', ['http']);
    // invokeHook rejects on hook errors so metadataRegistry can distinguish
    // 'plugin-error' (timeout/missing) from 'not-found' (empty result).
    await expect(registry.invokeHook('pp', 'fetchLyrics', {})).rejects.toThrow('boom');
    expect(registry.getPlugin('pp')!.lastError).toContain('boom');
    const log = registry.getAuditLog('pp');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ op: 'hook:fetchLyrics', ok: false });
    expect(log[0].detail).toContain('boom');
  });
  it('concurrent invokeHooks activate exactly once', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    deps.loader.activate.mockResolvedValue({
      hooks: { fetchLyrics: vi.fn(async () => 'lrc') }, deactivate: vi.fn(),
    });
    await registry.discover();
    await registry.enable('pp', ['http']);
    const [a, b] = await Promise.all([
      registry.invokeHook('pp', 'fetchLyrics', { title: 'Sun' }),
      registry.invokeHook('pp', 'fetchLyrics', { title: 'Sun' }),
    ]);
    expect(deps.loader.activate).toHaveBeenCalledTimes(1);
    expect(a).toBe('lrc');
    expect(b).toBe('lrc');
  });
  it('enable rejects for error-status plugins (no force-enable)', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'bad', manifestRaw: MANIFEST('bad', { permissions: ['not-a-permission'] }), builtin: false },
    ]);
    await registry.discover();
    expect(registry.getPlugin('bad')!.status).toBe('error');
    await expect(registry.enable('bad', [])).rejects.toThrow(/cannot enable/);
    expect(registry.getPlugin('bad')!.status).toBe('error');
    // and it can never be activated through the back door
    await expect(registry.ensureActive('bad')).rejects.toThrow(/not enabled/);
    expect(deps.loader.activate).not.toHaveBeenCalled();
  });
  it('ensureActive re-validates the manifest before activation', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp', { provides: { lyrics: true } }), builtin: true }]);
    await registry.discover();
    await registry.enable('pp', ['http']);
    // simulate a record whose manifest went bad between enable and activate
    const p = registry.getPlugin('pp')!;
    p.manifest = { ...MANIFEST('pp', { provides: { lyrics: true } }), main: '../../evil.js' };
    await expect(registry.invokeHook('pp', 'fetchLyrics', {})).rejects.toThrow(/manifest invalid/);
    expect(deps.loader.activate).not.toHaveBeenCalled();
    expect(registry.getPlugin('pp')!.status).toBe('error');
  });
  it('enable intersects grants with the known permission set', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: true }]);
    await registry.discover();
    await registry.enable('pp', ['http', 'metadata:write', 'root:all', 'nope']);
    const granted = registry.getPlugin('pp')!.perms.granted;
    expect(granted).toContain('http');
    expect(granted).toContain('metadata:write');
    expect(granted).not.toContain('root:all');
    expect(granted).not.toContain('nope');
  });
  it('discover deactivates the previous active instance before replacing it', async () => {
    const { registry, deps } = makeRegistry();
    const deactivate = vi.fn();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: true }]);
    deps.loader.activate.mockResolvedValue({ hooks: {}, deactivate });
    await registry.discover();
    await registry.enable('pp', ['http']);
    await registry.invokeHook('pp', 'fetchLyrics', {});
    expect(registry.getPlugin('pp')!.status).toBe('active');
    await registry.discover();
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(registry.getPlugin('pp')!.status).toBe('disabled');
  });
  it('emit only activates plugins that subscribe to the channel', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'sub', manifestRaw: MANIFEST('sub', { activationEvents: ['track:changed'] }), builtin: true },
      { id: 'nosub', manifestRaw: MANIFEST('nosub'), builtin: true },
    ]);
    const subCb = vi.fn();
    const subDeactivate = vi.fn();
    deps.loader.activate.mockImplementation(async () => ({
      hooks: { onTrackChanged: subCb }, deactivate: subDeactivate,
    }));
    await registry.discover();
    await registry.enable('sub', []);
    await registry.enable('nosub', []);
    await registry.emit('trackChanged', { id: 9 });
    expect(deps.loader.activate).toHaveBeenCalledTimes(1);
    expect(deps.loader.activate.mock.calls[0][0]).toBe('sub');
    expect(subCb).toHaveBeenCalledWith({ id: 9 });
  });
  it('trims track paths from hook payloads without player:read', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'blind', manifestRaw: MANIFEST('blind', { activationEvents: ['track:changed'] }), builtin: true },
      { id: 'reader', manifestRaw: MANIFEST('reader', { activationEvents: ['track:changed'] }), builtin: true },
    ]);
    const blindCb = vi.fn();
    const readerCb = vi.fn();
    deps.loader.activate.mockImplementation(async (id) => ({
      hooks: { onTrackChanged: id === 'blind' ? blindCb : readerCb },
      deactivate: vi.fn(),
    }));
    await registry.discover();
    await registry.enable('blind', []);
    await registry.enable('reader', ['player:read']);

    const track = { id: 9, title: 'Song', file_path: '/secret/song.mp3', cover_path: '/secret/c.jpg' };
    await registry.emit('trackChanged', track);

    expect(blindCb).toHaveBeenCalledWith({ id: 9, title: 'Song' });
    expect(readerCb).toHaveBeenCalledWith(track);
  });

  it('audit log is per-plugin and bounded', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: true }]);
    await registry.discover();
    for (let i = 0; i < 210; i++) registry.logOp('pp', 'op', i, true);
    const log = registry.getAuditLog('pp');
    expect(log.length).toBeLessThanOrEqual(200);
    expect(log[0].detail).toBe(210 - 200); // newest first
  });
  it('discover marks malformed manifests as error without affecting other plugins', async () => {
    const { registry, deps } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'bad', manifestRaw: { id: 'bad', name: 'Bad', apiVersion: 1, main: 'main.js', settings: [null] } },
      { id: 'throwing', manifestRaw: { id: 'throwing', apiVersion: 1, version: '1.0.0', main: 'main.js', get name() { throw new Error('boom'); } } },
      { id: 'good', manifestRaw: MANIFEST('good') },
    ]);
    await registry.discover();
    expect(registry.getPlugin('bad')!.status).toBe('error');
    expect(registry.getPlugin('bad')!.lastError).toContain('settings');
    expect(registry.getPlugin('throwing')!.status).toBe('error');
    expect(registry.getPlugin('throwing')!.lastError).toContain('manifest invalid');
    expect(registry.getPlugin('good')!.status).toBe('disabled');
  });
});

// The persisted `plugin_perms_<id>` blob is bound to the manifest identity. A
// deleted plugin directory used to leave its blob behind, so a different plugin
// reusing the id inherited `enabled` + every grant (P1 trust boundary).
describe('persisted grant identity', () => {
  it('restores enabled + grants when the stored fingerprint matches', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    await registry.discover();
    const manifest = registry.getPlugin('pp')!.manifest;
    state.plugin_perms_pp = JSON.stringify({
      enabled: true, granted: ['http'], fingerprint: await manifestFingerprint(manifest),
    });
    await registry.restoreState();
    expect(registry.getPlugin('pp')!.status).toBe('enabled');
    expect(registry.getPlugin('pp')!.perms).toEqual({ enabled: true, granted: ['http'] });
  });

  it('discards grants and forces disabled when the fingerprint belongs to another manifest', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    await registry.discover();
    state.plugin_perms_pp = JSON.stringify({
      enabled: true,
      granted: ['http', 'metadata:write'],
      fingerprint: await manifestFingerprint(MANIFEST('pp', { version: '0.9.0' })),
    });
    await registry.restoreState();
    const p = registry.getPlugin('pp')!;
    expect(p.status).toBe('disabled');
    expect(p.perms).toEqual({ enabled: false, granted: [] });
  });

  it('a different plugin replacing the id on disk cannot resurrect enabled + grants', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([
      { id: 'pp', manifestRaw: MANIFEST('pp', { name: 'Plugin A', version: '1.0.0' }), builtin: false },
    ]);
    await registry.discover();
    await registry.enable('pp', ['http', 'metadata:write']);
    expect(JSON.parse(state.plugin_perms_pp).fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Plugin A's directory was deleted; plugin B now claims the same id.
    deps.listPlugins.mockResolvedValue([
      { id: 'pp', manifestRaw: MANIFEST('pp', { name: 'Plugin B', version: '2.0.0', main: 'index.js' }), builtin: false },
    ]);
    await registry.refresh();
    const p = registry.getPlugin('pp')!;
    expect(p.status).toBe('disabled');
    expect(p.perms).toEqual({ enabled: false, granted: [] });
  });

  it('alpha blobs without a fingerprint are not trusted (re-consent required)', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    await registry.discover();
    state.plugin_perms_pp = JSON.stringify({ enabled: true, granted: ['http'] });
    await registry.restoreState();
    expect(registry.getPlugin('pp')!.status).toBe('disabled');
    expect(registry.getPlugin('pp')!.perms).toEqual({ enabled: false, granted: [] });
  });

  it('built-in plugins keep their persisted state without fingerprint checks', async () => {
    const { registry, state } = makeRegistry();
    state.plugin_perms_bb = JSON.stringify({ enabled: true, granted: ['http'] });
    registry.registerBuiltin({ id: 'bb', manifestRaw: MANIFEST('bb'), builtin: true });
    await registry.restoreState();
    expect(registry.getPlugin('bb')!.status).toBe('enabled');
    expect(registry.getPlugin('bb')!.perms).toEqual({ enabled: true, granted: ['http'] });

    // A stale fingerprint from an older built-in version is still ignored.
    state.plugin_perms_bb = JSON.stringify({
      enabled: true, granted: ['http'], fingerprint: await manifestFingerprint(MANIFEST('bb', { version: '0.1.0' })),
    });
    registry.registerBuiltin({ id: 'bb', manifestRaw: MANIFEST('bb'), builtin: true });
    await registry.restoreState();
    expect(registry.getPlugin('bb')!.status).toBe('enabled');
    expect(registry.getPlugin('bb')!.perms).toEqual({ enabled: true, granted: ['http'] });
  });

  it('uninstall clears the grant blob but leaves other plugin settings alone', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    state['plugin.pp.apiToken'] = 's3cret';
    state.plugin_seen_pp = '1';
    await registry.discover();
    await registry.enable('pp', ['http']);
    expect(state.plugin_perms_pp).toBeTruthy();

    await registry.uninstall('pp');
    expect(deps.uninstallPlugin).toHaveBeenCalledWith('pp');
    expect(state.plugin_perms_pp).toBe('');
    expect(state['plugin.pp.apiToken']).toBe('s3cret');
    expect(state.plugin_seen_pp).toBe('1');
    expect(registry.getPlugin('pp')).toBeUndefined();
  });

  it('uninstall clears the grant blob even when the native uninstall fails', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    await registry.discover();
    await registry.enable('pp', ['http']);
    deps.uninstallPlugin.mockRejectedValueOnce(new Error('bridge down'));
    await expect(registry.uninstall('pp')).rejects.toThrow('bridge down');
    expect(state.plugin_perms_pp).toBe('');
    expect(registry.getPlugin('pp')).toBeUndefined();
  });
});

describe('permission toggle flow against the real registry', () => {
  it('a disabled plugin is not enabled/persisted by a grant checkbox without confirmation', async () => {
    const { registry, deps, state } = makeRegistry();
    deps.listPlugins.mockResolvedValue([{ id: 'pp', manifestRaw: MANIFEST('pp'), builtin: false }]);
    await registry.discover();
    const pending: { id: string; grants: string[] }[] = [];
    const flow = createPermissionFlow({
      enable: (id, grants) => registry.enable(id, grants),
      disable: (id) => registry.disable(id),
      requestConsent: (plugin, grants) => pending.push({ id: plugin.id!, grants }),
    });

    await flow.toggleGrant(registry.getPlugin('pp')!, 'http', true);
    // The checkbox only opened the consent dialog: no grant blob, still off.
    expect(pending).toEqual([{ id: 'pp', grants: ['http'] }]);
    expect(registry.getPlugin('pp')!.status).toBe('disabled');
    expect(registry.getPlugin('pp')!.perms).toEqual({ enabled: false, granted: [] });
    expect(state.plugin_perms_pp).toBeUndefined();

    // Only the explicit confirmation enables and persists `enabled: true`.
    await flow.confirmConsent(registry.getPlugin('pp')!, pending[0].grants);
    expect(registry.getPlugin('pp')!.status).toBe('enabled');
    expect(JSON.parse(state.plugin_perms_pp)).toMatchObject({ enabled: true, granted: ['http'] });
  });
});
