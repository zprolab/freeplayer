// Source-level contract tests for the JS <-> native bridge.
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
//   1. createPlaylist's reply shape (now the portable C++ core, core/src),
//      the seam's validation (client.js) and the call site (usePlaylists.js)
//      all agree on "bare rowid number or reject".
//   2. Every method the client invokes is exposed by the injected bridge shim
//      (core/bridge/fp-shim.js), and every native method the shim invokes is
//      registered by the C++ core (core/src/core.cpp) or the platform host
//      (core/src/platform/apple `core.register`).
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

function collectFiles(dir, suffix) {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full, suffix));
    else if (full.endsWith(suffix)) out.push(full);
  }
  return out;
}

// ── parsers ──────────────────────────────────────────────────────────────────

/** Method names the client seam calls: `call('getTracks', …)`. */
function clientCallMethods() {
  const src = read('web/core/client.ts');
  return new Set([...src.matchAll(/\bcall\('(\w+)'/g)].map((m) => m[1]));
}

/** Method names the client subscribes to: `on('control', 'onPlaybackControl', cb)`. */
function clientSubscriptions() {
  const src = read('web/core/client.ts');
  const methods = new Set();
  for (const m of src.matchAll(/\bon\('[^']*',\s*'(\w+)'/g)) methods.add(m[1]);
  return methods;
}

/**
 * `window.freeplayer` wrappers from the single shim: wrapper name -> the native
 * method it invokes. Callback-registration wrappers (media keys, tray control,
 * EQ push) only write a window slot and have no native method, so their value is
 * null.
 */
function bridgeWrappers() {
  const src = read('core/bridge/fp-shim.js');
  const wrappers = new Map();
  for (const m of src.matchAll(/(\w+): function \([^)]*\) \{ return api\._invoke\('(\w+)'/g)) {
    wrappers.set(m[1], m[2]);
  }
  for (const m of src.matchAll(/(\w+): function \([^)]*\) \{ W\.__freeplayer/g)) {
    if (!wrappers.has(m[1])) wrappers.set(m[1], null);
  }
  return wrappers;
}

/** Native methods the bridge script invokes: `api._invoke('X')`. */
function bridgeInvokedMethods() {
  const src = read('core/bridge/fp-shim.js');
  return new Set([...src.matchAll(/api\._invoke\('(\w+)'/g)].map((m) => m[1]));
}

/** Native methods registered by the portable core: `dispatcher_.add[Async]("X")`. */
function coreRegisteredMethods() {
  const methods = new Set();
  for (const file of collectFiles(join(repo, 'core/src'), '.cpp')) {
    for (const m of readFileSync(file, 'utf8').matchAll(/dispatcher_\.add(?:Async)?\("(\w+)"/g)) {
      methods.add(m[1]);
    }
  }
  return methods;
}

/** Native methods served by the platform hosts: `handlers["X"] = { ... }`. */
function shellRegisteredMethods() {
  const methods = new Set();
  for (const file of collectFiles(join(repo, 'core/src/platform/apple'), '.swift')) {
    for (const m of readFileSync(file, 'utf8').matchAll(/handlers\["(\w+)"\]\s*=/g)) {
      methods.add(m[1]);
    }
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
  // The row write now lives in the portable core; the handler slice is small
  // enough to assert the exact reply/throw shapes without parsing C++.
  const cpp = read('core/src/core.cpp');
  const handlerStart = cpp.indexOf('dispatcher_.add("createPlaylist"');
  const handlerEnd = cpp.indexOf('dispatcher_.add("renamePlaylist"');
  const handler = cpp.slice(handlerStart, handlerEnd);

  it('core replies with a bare rowid and rejects on failure', () => {
    expect(handlerStart, 'createPlaylist registration not found').toBeGreaterThan(-1);
    expect(handlerEnd, 'renamePlaylist registration not found').toBeGreaterThan(handlerStart);
    // A dict reply (the old `["lastInsertRowid": … ]`) is the defect itself.
    expect(handler).not.toMatch(/lastInsertRowid/);
    expect(handler).toMatch(/return Json::integer\(id\);/);
    // Both failure paths reject: invalid args and a failed insert.
    expect([...handler.matchAll(/throw bridge::Reject\(/g)]).toHaveLength(2);
  });

  it('client seam accepts only a positive integer rowid', () => {
    const client = read('web/core/client.ts');
    const create = client.slice(client.indexOf('async create('), client.indexOf('rename:'));
    expect(create).toMatch(/typeof id !== 'number'/);
    expect(create).toMatch(/Number\.isInteger\(id\)/);
    expect(create).toMatch(/throw new Error\(`createPlaylist returned/);
  });

  it('call site uses the resolved number instead of unpacking a dict', () => {
    // The UI call site now goes through the backbone PlaylistStore; the store
    // validates the bare number reply (below) before returning it.
    const src = read('web/features/playlists/usePlaylists.ts');
    expect(src).toMatch(/const playlistId = await playlists\.create\(/);
    expect(src).not.toMatch(/lastInsertRowid/);
    expect(src).not.toMatch(/result\.id/);
    const store = read('web/domain/playlists/store.ts');
    expect(store).toMatch(/typeof id !== 'number'/);
  });

  it('the test bridge mock speaks the same contract as the host', () => {
    const setup = read('tests/setup.ts');
    expect(setup).toMatch(/createPlaylist: async \(\) => \d+/);
    expect(setup).not.toMatch(/lastInsertRowid/);
  });

  it('the seam rejects a dict reply end-to-end and passes a number through', async () => {
    const client = await import('../web/core/client');
    // One reference to the injected shim object: assigning through it mutates
    // the same `window.freeplayer` the client seam reads.
    const fp = window.freeplayer!;
    const original = fp.createPlaylist;
    try {
      fp.createPlaylist = async () => ({ lastInsertRowid: 7 });
      await expect(client.playlists.create({ name: 'x' })).rejects.toThrow(/row id was expected/);
      fp.createPlaylist = async () => 7;
      await expect(client.playlists.create({ name: 'x' })).resolves.toBe(7);
    } finally {
      fp.createPlaylist = original;
    }
  });
});

// ── method-set consistency ───────────────────────────────────────────────────

describe('client <-> bridge <-> native method sets', () => {
  const calls = clientCallMethods();
  const subscriptions = clientSubscriptions();
  const wrappers = bridgeWrappers();
  const invoked = bridgeInvokedMethods();
  const coreRegistered = coreRegisteredMethods();
  const shellRegistered = shellRegisteredMethods();
  const registered = new Set([...coreRegistered, ...shellRegistered]);

  it('parses every side of the boundary', () => {
    // If a regex stops matching, the assertions below become vacuous.
    expect(calls.size, 'no client call() methods parsed').toBeGreaterThan(40);
    expect(subscriptions.size, 'no client on() channels parsed').toBeGreaterThan(1);
    expect(wrappers.size, 'no window.freeplayer wrappers parsed').toBeGreaterThan(40);
    expect(invoked.size, 'no api._invoke() methods parsed').toBeGreaterThan(40);
    expect(coreRegistered.size, 'no core dispatcher methods parsed').toBeGreaterThan(40);
    expect(shellRegistered.size, 'no platform host registrations parsed').toBeGreaterThan(10);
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

  it('every native method the bridge invokes is registered by the core or a host', () => {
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
