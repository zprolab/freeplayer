// Source-level contract tests for the JS <-> Swift bridge.
//
// THE BUG THIS EXISTS FOR (P0-1, 2026-10 code review): creating a playlist
// failed 100% of the time. The native handler replied `["lastInsertRowid": n]`,
// the client seam only accepted a bare number and threw on anything else, and
// the caller then unwrapped `result.lastInsertRowid || result.id`. Three layers,
// three shapes, no layer able to notice the other two — the row was written to
// SQLite but the UI stayed empty, and retrying produced duplicate playlists.
//
// It is the same class of defect as the earlier readFile/updateTrack shape
// drift: a string-named RPC with an untyped reply has no single source of
// truth. This file therefore locks three things against the actual sources:
//
//   1. createPlaylist's reply shape (Swift), the seam's validation (client.js)
//      and the call site (usePlaylists.js) all agree on "number or reject".
//   2. Every method the client invokes is exposed by the injected bridge
//      script, and every native method the bridge invokes is registered.
//   3. The test bridge mock speaks the same reply shape as the host.
//
// These are source scans on purpose: the alternative is a running WKWebView,
// which the unit suite does not have. Each parser has a "finds both sides"
// sanity assertion so a refactor that changes the syntax fails loudly instead
// of leaving the checks vacuous.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const repo = join(__dirname, '..');

const read = (rel) => readFileSync(join(repo, rel), 'utf8');

/** Strip `//` line comments so prose that names a forbidden shape cannot pass. */
function stripSwiftComments(src) {
  return src
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

function swiftSources(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...swiftSources(full));
    else if (full.endsWith('.swift')) out.push(full);
  }
  return out;
}

// ── parsers ──────────────────────────────────────────────────────────────────

/** Method names the client seam calls: `call('getTracks', …)`. */
function clientCallMethods() {
  const src = read('src/core/client.js');
  return new Set([...src.matchAll(/\bcall\('(\w+)'/g)].map((m) => m[1]));
}

/** Method names the client subscribes to: `on('control', 'onPlaybackControl', cb)`. */
function clientSubscriptions() {
  const src = read('src/core/client.js');
  const methods = new Set();
  for (const m of src.matchAll(/\bon\('[^']*',\s*'(\w+)'/g)) methods.add(m[1]);
  return methods;
}

/**
 * `window.freeplayer` wrappers: wrapper name -> the native method it invokes.
 * Callback-registration wrappers (media keys, tray control, EQ push) only write
 * a window slot and have no native method, so their value is null.
 */
function bridgeWrappers() {
  const src = read('shell/Sources/Bridge/BridgeScript.swift');
  const wrappers = new Map();
  for (const m of src.matchAll(/(\w+):\s*\([^)]*\)\s*=>\s*api\._invoke\('(\w+)'/g)) {
    wrappers.set(m[1], m[2]);
  }
  for (const m of src.matchAll(/(\w+):\s*\([^)]*\)\s*=>\s*\{\s*window\.__freeplayer/g)) {
    if (!wrappers.has(m[1])) wrappers.set(m[1], null);
  }
  return wrappers;
}

/** Native methods the bridge script invokes: `api._invoke('X')`. */
function bridgeInvokedMethods() {
  const src = read('shell/Sources/Bridge/BridgeScript.swift');
  return new Set([...src.matchAll(/api\._invoke\('(\w+)'/g)].map((m) => m[1]));
}

/** Native methods registered by the Swift shell: `core.register("X")`. */
function registeredMethods() {
  const methods = new Set();
  for (const file of swiftSources(join(repo, 'shell/Sources'))) {
    for (const m of readFileSync(file, 'utf8').matchAll(/\.register\("(\w+)"\)/g)) methods.add(m[1]);
  }
  return methods;
}

// The only client name that is deliberately not a 1:1 native method name: the
// renderer calls `openEq`, the host window operation is registered as
// `openEqWindow` (the bridge wrapper does the translation). Any new remap must
// be added here — that keeps it visible instead of hidden in a wrapper.
const METHOD_ALIASES = Object.freeze({ openEq: 'openEqWindow' });

// ── createPlaylist reply contract (P0-1) ─────────────────────────────────────

describe('createPlaylist reply contract', () => {
  const swift = stripSwiftComments(read('shell/Sources/Bridge/FPBridge+Playlists.swift'));
  const handlerStart = swift.indexOf('core.register("createPlaylist")');
  const handlerEnd = swift.indexOf('core.register("renamePlaylist")');
  const handler = swift.slice(handlerStart, handlerEnd);

  it('host replies with a bare rowid and rejects on failure', () => {
    expect(handlerStart, 'createPlaylist registration not found').toBeGreaterThan(-1);
    expect(handlerEnd, 'renamePlaylist registration not found').toBeGreaterThan(handlerStart);
    // A dict reply (the old `["lastInsertRowid": … ]`) is the defect itself.
    expect(handler).not.toMatch(/lastInsertRowid/);
    expect(handler).toMatch(/call\.reply\(NSNumber\(value:\s*newId\)\)/);
    // Both failure paths reject: invalid args and a failed insert.
    expect([...handler.matchAll(/call\.reject\(/g)]).toHaveLength(2);
  });

  it('client seam accepts only a positive integer rowid', () => {
    const client = read('src/core/client.js');
    const create = client.slice(client.indexOf('async create(data)'), client.indexOf('rename:'));
    expect(create).toMatch(/typeof id !== 'number'/);
    expect(create).toMatch(/Number\.isInteger\(id\)/);
    expect(create).toMatch(/throw new Error\(`createPlaylist returned/);
  });

  it('call site uses the resolved number instead of unpacking a dict', () => {
    const src = read('src/features/playlists/usePlaylists.js');
    expect(src).toMatch(/const playlistId = await client\.playlists\.create\(/);
    expect(src).not.toMatch(/lastInsertRowid/);
    expect(src).not.toMatch(/result\.id/);
  });

  it('the test bridge mock speaks the same contract as the host', () => {
    const setup = read('tests/setup.js');
    expect(setup).toMatch(/createPlaylist: async \(\) => \d+/);
    expect(setup).not.toMatch(/lastInsertRowid/);
  });

  it('the seam rejects a dict reply end-to-end and passes a number through', async () => {
    const client = await import('../src/core/client.js');
    const original = window.freeplayer.createPlaylist;
    try {
      window.freeplayer.createPlaylist = async () => ({ lastInsertRowid: 7 });
      await expect(client.playlists.create({ name: 'x' })).rejects.toThrow(/row id was expected/);
      window.freeplayer.createPlaylist = async () => 7;
      await expect(client.playlists.create({ name: 'x' })).resolves.toBe(7);
    } finally {
      window.freeplayer.createPlaylist = original;
    }
  });
});

// ── method-set consistency ───────────────────────────────────────────────────

describe('client <-> bridge <-> native method sets', () => {
  const calls = clientCallMethods();
  const subscriptions = clientSubscriptions();
  const wrappers = bridgeWrappers();
  const invoked = bridgeInvokedMethods();
  const registered = registeredMethods();

  it('parses every side of the boundary', () => {
    // If a regex stops matching, the assertions below become vacuous.
    expect(calls.size, 'no client call() methods parsed').toBeGreaterThan(40);
    expect(subscriptions.size, 'no client on() channels parsed').toBeGreaterThan(1);
    expect(wrappers.size, 'no window.freeplayer wrappers parsed').toBeGreaterThan(40);
    expect(invoked.size, 'no api._invoke() methods parsed').toBeGreaterThan(40);
    expect(registered.size, 'no core.register() methods parsed').toBeGreaterThan(40);
  });

  it('every method the client calls is exposed by the injected bridge', () => {
    // The wrapper keeps its own name (`openEq`); only the native method it
    // invokes may be renamed. That is what lets a browser API name and a native
    // window-operation name differ without hiding a missing method.
    const missing = [...calls].filter((name) => !wrappers.has(name));
    expect(missing).toEqual([]);
  });

  it('every callback channel the client subscribes to is exposed', () => {
    const missing = [...subscriptions].filter((name) => !wrappers.has(name));
    expect(missing).toEqual([]);
  });

  it('every native method the bridge invokes is registered by the shell', () => {
    const missing = [...invoked].filter((name) => !registered.has(name));
    expect(missing).toEqual([]);
  });

  it('every wrapper target is a registered native method', () => {
    const missing = [...wrappers.entries()]
      .filter(([, target]) => target && !registered.has(target))
      .map(([wrapper, target]) => `${wrapper} -> ${target}`);
    expect(missing).toEqual([]);
  });

  it('the alias table stays complete and points at registered methods', () => {
    for (const [clientName, nativeName] of Object.entries(METHOD_ALIASES)) {
      expect(calls.has(clientName), `${clientName} is no longer a client call`).toBe(true);
      expect(wrappers.get(clientName), `bridge wrapper ${clientName} must invoke ${nativeName}`).toBe(nativeName);
      expect(registered.has(nativeName), `${nativeName} is not registered`).toBe(true);
    }
    // Any rename a wrapper performs must be declared in the table, otherwise a
    // wrapper could hide a broken chain behind a different name.
    const undeclared = [...wrappers.entries()]
      .filter(([wrapper, target]) => target && wrapper !== target)
      .filter(([wrapper, target]) => METHOD_ALIASES[wrapper] !== target)
      .map(([wrapper, target]) => `${wrapper} -> ${target}`);
    expect(undeclared).toEqual([]);
  });
});
