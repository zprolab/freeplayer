// The contract manifest is the single source of truth: generated files must be
// in sync, and the test host must speak the same shapes as the generated
// validators (the old FakeBridge was hand-written against the same wrong types
// as the app, which is how getStats/importFiles drifted).
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { BridgeClient, FakeBridge } from '@/bridge';
import { methodResultValidators } from '@/contract/generated/validators';
import { makeTrack } from '@/domain/playback/test-doubles';

const root = join(__dirname, '..');

describe('contract manifest generation', () => {
  it('generated files are up to date with contract.manifest.json', () => {
    expect(() => execFileSync(process.execPath, [join(root, 'scripts/generate-contract.mjs'), '--check'], { cwd: root })).not.toThrow();
  });

  it('FakeBridge replies pass the generated validators for every Tier-A method', async () => {
    const fake = new FakeBridge({
      tracks: [makeTrack({ id: 1 })],
      playlists: [{ id: 1, name: 'Mix', description: null, created_at: '', updated_at: '' }],
      settings: { volume: '0.5' },
      eq: { enabled: true, gains: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'Custom' },
      scanFiles: ['/src/a.wav'],
    });
    const client = new BridgeClient({ api: fake.api });

    for (const [method, validate] of Object.entries(methodResultValidators)) {
      const args = method === 'scanDirectory'
        ? ['/src']
        : method === 'importFiles'
          ? [{ files: ['/src/a.wav'] }]
          : method === 'setSetting'
            ? [{ key: 'volume', value: '0.42' }]
            : method === 'getSetting'
              ? ['volume']
              : method === 'getPlaylistTracks' || method === 'getTrack'
                ? [1]
                : method === 'getStats'
                  ? ['plays']
                  : method === 'getPlayHistory'
                    ? [30]
                    : method === 'getCover'
                      ? ['']
                      : [];
      type Invoke = (this: BridgeClient, name: string, ...callArgs: unknown[]) => Promise<unknown>;
      const reply = await (client.invoke as unknown as Invoke).call(client, method, ...args);
      expect(() => validate(reply, method), method).not.toThrow();
    }
  });
});

describe('test host contract', () => {
  it('rejects a FakeBridge reply that lies about a manifest-covered shape', async () => {
    const bad = { ...makeTrack({ id: 1 }), duration: 'fast' };
    const fake = new FakeBridge({ tracks: [bad as never] });
    const client = new BridgeClient({ api: fake.api });
    await expect(client.invoke('getTracks')).rejects.toThrow(/expected number/);
  });
});
