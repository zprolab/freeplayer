// Plugin settings codec — the read/write pair that fixes the P1-4 asymmetry.
//
// THE BUG THIS EXISTS FOR: the Plugins page wrote JSON text
// (`JSON.stringify(value)`) while `api.pluginSettings.get()` handed plugins the
// raw stored string. After a user edited the MusicBrainz endpoint/token in the
// UI, the plugin received `"https://…"` — quotes included — so every request
// URL was malformed and autocomplete failed silently. Numbers worked only
// because of implicit coercion.
//
// `readPluginSetting`/`writePluginSetting` now own that encoding for the whole
// `plugin.<id>.<key>` namespace; these tests drive them through the same client
// seam the app uses (tests/setup.ts mock) and cover values written before the
// codec existed (bare strings).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  decodePluginSetting,
  encodePluginSetting,
  pluginSettingKey,
  readPluginSetting,
  writePluginSetting,
} from '@/domain/settings/plugin';

const PLUGIN = 'musicbrainz-meta';

// The bridge surface these tests drive directly. `window.freeplayer` is a
// loose index-signature bag in the production typings, so narrow it to the two
// settings RPCs the host actually installs and hand back the same object.
type SettingsBridge = {
  getSetting: (key: string) => Promise<string | null>;
  setSetting: (payload: { key: string; value: unknown }) => Promise<void>;
};
function settingsBridge(): SettingsBridge {
  return window.freeplayer as unknown as SettingsBridge;
}

/**
 * Replace the bridge settings methods with an in-memory table shaped exactly
 * like the host's: one raw value per key. `setSetting` takes `{ key, value }`
 * because that is the payload BridgeScript.swift sends.
 */
function installSettingsStore() {
  const store = new Map();
  const fp = settingsBridge();
  const originalGet = fp.getSetting;
  const originalSet = fp.setSetting;
  fp.getSetting = async (key) => (store.has(key) ? store.get(key) : null);
  fp.setSetting = async ({ key, value }) => { store.set(key, value); };
  return {
    store,
    restore() {
      fp.getSetting = originalGet;
      fp.setSetting = originalSet;
    },
  };
}

let bridge;
beforeEach(() => { bridge = installSettingsStore(); });
afterEach(() => { bridge.restore(); });

describe('plugin setting keys', () => {
  it('live in the plugin namespace the native allowlist expects', () => {
    expect(pluginSettingKey('musicbrainz-meta', 'apiToken')).toBe('plugin.musicbrainz-meta.apiToken');
    // A dotted setting key stays one level below the plugin id.
    expect(pluginSettingKey('p', 'nested.key')).toBe('plugin.p.nested.key');
  });
});

describe('readPluginSetting / writePluginSetting', () => {
  it('round-trips strings, numbers and booleans through one encoding', async () => {
    const cases: [string, unknown][] = [
      ['apiToken', 'token-abc'],
      ['apiEndpoint', 'https://musicbrainz.org/ws/2/'],
      ['timeoutMs', 1200],
      ['ratio', 0.8],
      ['enabled', true],
      ['preferLocal', false],
    ];
    for (const [key, value] of cases) {
      await writePluginSetting(PLUGIN, key, value);
      // Stored form is JSON text: this is what makes the type survive sqlite.
      expect(bridge.store.get(pluginSettingKey(PLUGIN, key))).toBe(JSON.stringify(value));
      // Read form is the original JS value, not the JSON text.
      await expect(readPluginSetting(PLUGIN, key, null)).resolves.toEqual(value);
    }
  });

  it('gives plugins the unquoted value the UI wrote (the P1-4 fix)', async () => {
    // Simulate the UI: write via the codec, then read as a plugin would.
    await writePluginSetting(PLUGIN, 'apiToken', 's3cret');
    const storedRaw = bridge.store.get(pluginSettingKey(PLUGIN, 'apiToken'));
    expect(storedRaw).toBe('"s3cret"'); // the wire form still carries quotes
    await expect(readPluginSetting(PLUGIN, 'apiToken', '')).resolves.toBe('s3cret');
  });

  it('reads legacy bare strings written before the codec existed', async () => {
    const key = pluginSettingKey(PLUGIN, 'apiToken');
    // Old rows were stored raw; most are not valid JSON at all.
    bridge.store.set(key, 'token');
    await expect(readPluginSetting(PLUGIN, 'apiToken', 'fallback')).resolves.toBe('token');

    bridge.store.set(pluginSettingKey(PLUGIN, 'endpoint'), 'http://127.0.0.1:8080/ws');
    await expect(readPluginSetting(PLUGIN, 'endpoint', 'fallback')).resolves.toBe('http://127.0.0.1:8080/ws');

    // '0.8' and 'true' ARE valid JSON, so they decode to the number/boolean
    // those legacy rows meant (a string coercion would keep them strings).
    bridge.store.set(pluginSettingKey(PLUGIN, 'ratio'), '0.8');
    await expect(readPluginSetting(PLUGIN, 'ratio', null)).resolves.toBe(0.8);
    bridge.store.set(pluginSettingKey(PLUGIN, 'enabled'), 'true');
    await expect(readPluginSetting(PLUGIN, 'enabled', null)).resolves.toBe(true);
  });

  it('falls back for never-written and cleared settings', async () => {
    await expect(readPluginSetting(PLUGIN, 'missing', 'default')).resolves.toBe('default');
    bridge.store.set(pluginSettingKey(PLUGIN, 'cleared'), '');
    await expect(readPluginSetting(PLUGIN, 'cleared', 'default')).resolves.toBe('default');
  });

  it('falls back instead of throwing when the bridge read fails', async () => {
    settingsBridge().getSetting = async () => { throw new Error('bridge down'); };
    await expect(readPluginSetting(PLUGIN, 'apiToken', 'fallback')).resolves.toBe('fallback');
  });

  it('surfaces a failed write instead of swallowing it', async () => {
    settingsBridge().setSetting = async () => { throw new Error('disk full'); };
    await expect(writePluginSetting(PLUGIN, 'apiToken', 'x')).rejects.toThrow('disk full');
  });
});

describe('codec primitives', () => {
  it('encode is JSON.stringify and decode is its best-effort inverse', () => {
    expect(encodePluginSetting('x')).toBe('"x"');
    expect(encodePluginSetting(0.8)).toBe('0.8');
    expect(encodePluginSetting(false)).toBe('false');
    expect(decodePluginSetting('"x"', null)).toBe('x');
    expect(decodePluginSetting('0.8', null)).toBe(0.8);
    expect(decodePluginSetting('false', null)).toBe(false);
  });

  it('decode keeps non-string values as-is', () => {
    expect(decodePluginSetting(0.8, null)).toBe(0.8);
    expect(decodePluginSetting(false, null)).toBe(false);
  });

  it('decode returns the fallback for missing/empty rows', () => {
    expect(decodePluginSetting(undefined, 'd')).toBe('d');
    expect(decodePluginSetting(null, 'd')).toBe('d');
    expect(decodePluginSetting('', 'd')).toBe('d');
  });
});

// Guard the call sites: the whole point is that no other file decodes plugin
// settings on its own. If this regresses, the codec exists but is bypassed.
describe('single codec call site', () => {
  it('App.jsx and PluginPage.jsx delegate to the helpers', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '..');
    const app = readFileSync(join(root, 'web/App.tsx'), 'utf8');
    const page = readFileSync(join(root, 'web/features/plugins/ui/PluginPage.tsx'), 'utf8');

    for (const [name, src] of [['App.jsx', app], ['PluginPage.jsx', page]]) {
      expect(src, `${name} must use the codec`).toMatch(/readPluginSetting|writePluginSetting/);
      // No hand-rolled decode/encode next to the helper call.
      expect(src, `${name} must not JSON.parse plugin settings`).not.toMatch(/JSON\.parse\(stored\)/);
    }
    expect(page).not.toMatch(/JSON\.stringify\(value\)/);
  });
});
