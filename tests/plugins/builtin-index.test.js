import { describe, it, expect, vi } from 'vitest';
import { BUILTIN_PLUGINS } from '../../src-next/legacy/plugins/builtin';
import { validateManifest } from '../../src-next/legacy/plugins/manifest';
import { createLoader } from '../../src-next/legacy/plugins/loader';
import diagnosticsManifest from '../../src-next/legacy/plugins/builtin/diagnostics/manifest.json';

describe('BUILTIN_PLUGINS', () => {
  it('entries carry id/manifestRaw/builtin/module with a valid manifest', () => {
    expect(BUILTIN_PLUGINS.map((p) => p.id)).toEqual([
      'lrclib-lyrics', 'itunes-cover', 'musicbrainz-meta', 'extended-stats',
    ]);
    for (const p of BUILTIN_PLUGINS) {
      expect(p.builtin).toBe(true);
      expect(p.manifestRaw.id).toBe(p.id);
      expect(validateManifest(p.manifestRaw).ok).toBe(true);
      expect(typeof p.module.activate).toBe('function');
    }
  });
  it('all builtin icons share the same 24px outline style', () => {
    const prefix = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '
      + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">';
    const manifests = [...BUILTIN_PLUGINS.map((p) => p.manifestRaw), diagnosticsManifest];
    for (const manifest of manifests) {
      expect(typeof manifest.icon, `${manifest.id} icon`).toBe('string');
      expect(manifest.icon.startsWith(prefix), `${manifest.id} icon style`).toBe(true);
      expect(manifest.icon.endsWith('</svg>'), `${manifest.id} icon closed`).toBe(true);
      // No intrinsic size on the root: the card stylesheet owns 20px/20px.
      const rootTag = manifest.icon.slice(0, manifest.icon.indexOf('>') + 1);
      expect(rootTag, `${manifest.id} intrinsic size`).not.toMatch(/(?:^|\s)(width|height)=/);
      expect(validateManifest(manifest).ok, `${manifest.id} manifest`).toBe(true);
    }
  });

  it('the loader activates each builtin via its module, without importUrl', async () => {
    const loader = createLoader({
      readFile: vi.fn(async () => null),
      importUrl: vi.fn(async () => { throw new Error('importUrl must not be used for builtins'); }),
      // eslint-disable-next-line no-unused-vars -- stub keeps the real createApi(id) shape
        createApi: vi.fn((id) => ({
        http: {
          getJson: vi.fn(async () => ({ ok: true, status: 200, body: { syncedLyrics: '[00:01.00]hi' } })),
          getBase64: vi.fn(async () => ({ ok: true, status: 200, base64: 'b64' })),
        },
        pluginSettings: { get: vi.fn(async () => null) },
      })),
      onDenied: vi.fn(),
    });
    for (const p of BUILTIN_PLUGINS) {
      const entry = { manifest: validateManifest(p.manifestRaw).manifest, builtin: true, module: p.module };
      const res = await loader.activate(p.id, entry);
      const hook = res.hooks.fetchLyrics || res.hooks.fetchCover || res.hooks.query;
      expect(typeof hook).toBe('function');
      res.deactivate();
    }
  });
});
