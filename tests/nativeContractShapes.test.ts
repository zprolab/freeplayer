// The web contract must describe what the C++ core actually serialises.
// These tests derive the wire keys from the native sources (like
// coreSchemaGenerated.test.ts does for SQL) instead of trusting a hand-typed
// fixture, which is how getStats/importFiles drifted before.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BridgeClient, FakeBridge } from '@/bridge';
import { parseStatsSummary } from '@/contract/guards';
import { mergeImportResults } from '@/domain/import/service';

const root = join(__dirname, '..');

describe('getStats wire shape', () => {
  it('matches the keys the core sets in history_stats.cpp', async () => {
    const cpp = readFileSync(join(root, 'core/src/library/history_stats.cpp'), 'utf8');
    const start = cpp.indexOf('Json Library::getStats');
    const end = cpp.indexOf('// ── Extended Stats plugin surface', start);
    const nativeKeys = new Set(
      [...cpp.slice(start, end).matchAll(/stats\.set\("([^"]+)"/g)].map((m) => m[1]),
    );
    expect(nativeKeys.size).toBeGreaterThan(4);

    const fake = new FakeBridge({ tracks: [{ id: 1, duration: 3 } as never] });
    const reply = await new BridgeClient({ api: fake.api }).invoke('getStats', 'plays');
    const parsed = parseStatsSummary(reply);
    expect(new Set(Object.keys(parsed))).toEqual(nativeKeys);
  });
});

describe('importFiles wire shape', () => {
  it('per-file errors are { file, error } objects, and the summary keeps them', () => {
    const cpp = readFileSync(join(root, 'core/src/import/import.cpp'), 'utf8');
    const append = cpp.slice(cpp.indexOf('void appendError'), cpp.indexOf('/// Persist the lyrics'));
    expect(append).toMatch(/entry\.set\("file"/);
    expect(append).toMatch(/entry\.set\("error"/);

    const merged = mergeImportResults([
      { imported: 1, skipped: 0, errors: [{ file: '/a.flac', error: 'decode failed' }] },
    ]);
    expect(merged).toEqual({
      imported: 1,
      skipped: 0,
      errors: [{ file: '/a.flac', error: 'decode failed' }],
      error: null,
    });
  });

  it('the core replies with imported/skipped/errors', () => {
    const cpp = readFileSync(join(root, 'core/src/import/import.cpp'), 'utf8');
    expect(cpp).toMatch(/result\.set\("imported"/);
    expect(cpp).toMatch(/result\.set\("skipped"/);
    expect(cpp).toMatch(/result\.set\("errors"/);
  });
});
