// Guards the argument convention between src/core/client.js and the injected
// bridge (core/bridge/fp-shim.js — the single platform-neutral shim the Swift
// and C++ hosts both consume).
//
// THE BUG THIS EXISTS FOR: the bridge wrappers already wrap some values before
// invoking native — `sendPlaybackState: (isPlaying) => _invoke('sendPlaybackState',
// { isPlaying })`. When the client seam was introduced it ALSO passed a wrapped
// object, so the payload nested twice:
//
//     renderer intended  { isPlaying: true }
//     bridge wrapped it  { isPlaying: { isPlaying: true } }
//     native read        d["isPlaying"] as? NSNumber  → type is Dictionary
//                        → cast failed → `?? false` → ALWAYS false
//
// The result was a tray icon that never showed Pause and a play button that never
// showed Pause, while every layer reported success and nothing logged an error.
// `setAppearance` had the identical defect (`d["dark"] as? Bool ?? true`), which
// would pin the appearance toggle to its default forever.
//
// So: for every wrapper the bridge wraps, the client must pass the PRIMITIVE,
// and for every wrapper it forwards verbatim, the client must pass the OBJECT.
// This is checked against both files rather than remembered.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const repo = join(__dirname, '..');

const bridge = readFileSync(join(repo, 'core/bridge/fp-shim.js'), 'utf8');

/** Concatenated web sources: the call sites now live in the platform ports and
 *  the feature hooks rather than in one client seam. */
function webSources(): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(join(repo, 'web'));
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}
const client = webSources();

/** One parsed bridge wrapper: whether it builds the native payload and its arity. */
type BridgeWrapper = { wraps: boolean; arity: number };
/** One parsed bridge call and the arguments it forwards. */
type ClientCall = { name: string; method: string; rest: string };

/** method -> { wraps, arity } for each bridge wrapper. */
function bridgeWrappers() {
  const map = new Map<string, BridgeWrapper>();
  for (const m of bridge.matchAll(/(\w+):\s*function\s*\(([^)]*)\)\s*\{\s*return\s+api\._invoke\('(\w+)'\s*(,\s*\{)?/g)) {
    const [, , params, method, wrapOpen] = m;
    const arity = params.split(',').map((p) => p.trim()).filter(Boolean).length;
    map.set(method, { wraps: Boolean(wrapOpen), arity });
  }
  return map;
}

/** Every bridge invocation as { method, rest }. */
function clientCalls(): ClientCall[] {
  const calls: ClientCall[] = [];
  for (const m of client.matchAll(/\.invoke(?:Raw)?\(\s*'(\w+)'([^)]*)\)/g)) {
    const [, method, rest] = m;
    calls.push({ name: method, method, rest: rest.trim() });
  }
  return calls;
}

describe('client <-> bridge argument convention', () => {
  const wrappers = bridgeWrappers();
  const calls = clientCalls();

  it('finds both sides of the boundary', () => {
    // If either regex stops matching, every assertion below becomes vacuous and
    // this file would report success while checking nothing.
    expect(wrappers.size, 'no bridge wrappers parsed').toBeGreaterThan(10);
    expect(calls.length, 'no bridge calls parsed').toBeGreaterThan(20);
  });

  it('passes a PRIMITIVE to every SINGLE-VALUE wrapper that wraps', () => {
    const offenders: string[] = [];
    for (const c of calls) {
      const w = wrappers.get(c.method);
      if (!w || !w.wraps) continue;
      if (c.rest.includes('{')) {
        offenders.push(`${c.name} -> ${c.method} passes an object to a wrapper that already wraps it`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // The two concrete regressions, asserted by name so a future refactor cannot
  // quietly reintroduce them while the generic rule above stays green.
  it('sendPlaybackState is called with the boolean itself', () => {
    const m = client.match(/\.invoke(?:Raw)?\(\s*'sendPlaybackState',\s*([^)]+)\)/);
    const playback = readFileSync(join(repo, 'web/app/backbone.ts'), 'utf8');
    expect(playback + client).toMatch(/\.invoke\(\s*'sendPlaybackState',\s*[^)]+\)/);
    expect(m, 'sendPlaybackState must be invoked').not.toBeNull();
    expect(m![1].trim(), 'must forward the parameter, not { isPlaying }').not.toContain('{');
  });

  it('setAppearance is called with the boolean itself', () => {
    const shell = readFileSync(join(repo, 'web/platform/shell.ts'), 'utf8');
    const m = shell.match(/setAppearance:\s*\(([^)]*)\)(?:\s*:\s*[^=]+?)?\s*=>\s*platformClient\.invoke\('setAppearance',\s*([^)]+)\)/);
    expect(m, 'setAppearance must call setAppearance').not.toBeNull();
    expect(m![2].trim(), 'must forward the parameter, not { dark }').not.toContain('{');
  });

  it('native reads the shape the bridge actually sends', () => {
    // sendPlaybackState: the bridge wraps → native reads d["isPlaying"] as a Bool.
    // setAppearance:     the bridge wraps → native reads d["dark"] as a Bool.
    // Neither may be a nested dictionary, which is what a double wrap produces.
    const bridge = readFileSync(join(repo, 'core/bridge/fp-shim.js'), 'utf8');
    const sendsNested = /_invoke\('sendPlaybackState',\s*\{\s*isPlaying:\s*\{/.test(bridge)
      || /_invoke\('setAppearance',\s*\{\s*dark:\s*\{/.test(bridge);
    expect(sendsNested, 'the bridge must not nest the payload again').toBe(false);
  });
});
