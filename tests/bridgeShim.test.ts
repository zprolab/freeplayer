// Guards the single platform-neutral bridge shim (core/bridge/fp-shim.js).
//
// THE BUG THIS EXISTS FOR: the `window.freeplayer` surface used to exist twice —
// a Swift raw string in the Apple host and an inline
// copy in core/tools/devhost/bridge_transport.cpp. Two copies of a 60-method
// RPC surface drift: the smoke test was the only thing comparing them, and only
// while a headless Chrome run was possible. This file makes the JS file the one
// source of truth and fails fast on every kind of drift:
//
//   a. the generated Swift constant carries the JS byte-for-byte (Apple hosts),
//   b. every method src/core/client.js calls is a wrapper in the shim,
//   c. every wrapper is answerable (core registry or devhost host methods),
//   d. the drag selectors and native->renderer event slots still match the
//      app's CSS / the client's subscription names.
//
// Like the older bridge tests these are source scans: the alternative is a
// running WKWebView and a running devhost, which the unit suite does not have.
// Each parser has a "finds both sides" sanity assertion so a syntax change
// fails loudly instead of making the checks vacuous.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractSwiftSource,
  renderSwift,
  assertEmbeddable,
  SHIM_PATH,
  SWIFT_PATH,
  REPO_ROOT,
} from '../scripts/gen-bridge-shim.mjs';

const read = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
// Repository text is LF; a Windows checkout with core.autocrlf may hand back
// CRLF. The generated-Swift contract below is about the JS bytes, not the
// checkout's line endings.
const normalizeEol = (text) => text.replace(/\r\n/g, '\n');

const shim = normalizeEol(read('core/bridge/fp-shim.js'));
const swift = normalizeEol(read('core/src/platform/apple/shared/BridgeShim.swift'));
const webTsFiles = (() => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(join(REPO_ROOT, 'web'));
  return files;
})();
const client = webTsFiles.map((file) => readFileSync(file, 'utf8')).join('\n');

// ── parsers ──────────────────────────────────────────────────────────────────

/**
 * `window.freeplayer` wrappers parsed from the shim:
 *   wrapper name -> { target: native method | null, slot: window slot | null }
 * Callback-registration wrappers (`onMediaKey`, `onPlaybackControl`,
 * `onEqChange`) only assign a window slot and have no native target.
 */
function shimWrappers() {
  const wrappers = new Map();
  const re = /(\w+): function \(([^)]*)\) \{ (?:return api\._invoke\('(\w+)'|W\.(__freeplayer\w+Handler) = callback;)/g;
  for (const m of shim.matchAll(re)) {
    const [, name, params, target, slot] = m;
    wrappers.set(name, {
      target: target || null,
      slot: slot || null,
      arity: params.split(',').map((p) => p.trim()).filter(Boolean).length,
    });
  }
  return wrappers;
}

/** Native methods the shim invokes: `api._invoke('X'`. */
function shimInvokedMethods() {
  return new Set([...shim.matchAll(/api\._invoke\('(\w+)'/g)].map((m) => m[1]));
}

/** Methods the renderer calls through the bridge: `.invoke('X'`/`.invokeRaw('X'`. */
function clientCallMethods() {
  return new Set([...client.matchAll(/\.invoke(?:Raw)?\(\s*'(\w+)'/g)].map((m) => m[1]));
}

/** Native -> renderer channels the bridge event layer subscribes to. */
function clientSubscriptionMethods() {
  const events = read('web/bridge/events.ts');
  return new Set([...events.matchAll(/\b(onMediaKey|onPlaybackControl|onEqChange)\b/g)].map((m) => m[1]));
}

/** Bridge methods the portable C++ core owns (`dispatcher_.add[Async]("X"`). */
function coreRegisteredMethods() {
  const cpp = read('core/src/core.cpp');
  return new Set([...cpp.matchAll(/dispatcher_\.add(?:Async)?\("(\w+)"/g)].map((m) => m[1]));
}

/**
 * Methods the C++ devhost answers itself when the core does not own them.
 * Parsed from `method == "X"` checks (including the shared accept-chain), so
 * adding a host method to the devhost registers it here automatically.
 */
function devhostHandledMethods() {
  const cpp = read('core/tools/devhost/bridge_transport.cpp');
  return new Set([...cpp.matchAll(/method == "(\w+)"/g)].map((m) => m[1]));
}

// ── a. generated Swift == the JS file, byte-for-byte ────────────────────────

describe('generated Swift bridge constant', () => {
  it('lives at the paths both hosts consume', () => {
    expect(SHIM_PATH).toBe(join(REPO_ROOT, 'core', 'bridge', 'fp-shim.js'));
    expect(SWIFT_PATH).toBe(join(REPO_ROOT, 'core', 'src', 'platform', 'apple', 'shared', 'BridgeShim.swift'));
  });

  it('carries the JS source byte-for-byte', () => {
    const embedded = extractSwiftSource(swift);
    expect(embedded, 'generated Swift does not contain a #""" raw string').not.toBeNull();
    expect(embedded).toBe(shim);
    expect(swift.includes(shim), 'the JS bytes are not present verbatim').toBe(true);
  });

  it('is up to date with the generator', () => {
    expect(swift, 'run: node scripts/gen-bridge-shim.mjs').toBe(renderSwift(shim));
  });

  it('keeps the symbol the Apple call sites already use', () => {
    expect(swift).toMatch(/enum BridgeScript \{/);
    expect(swift).toMatch(/static let source = #"""/);
    // The header must name the source of truth so an editor knows not to edit it.
    expect(swift).toMatch(/GENERATED FILE/);
    expect(swift).toMatch(/core\/bridge\/fp-shim\.js/);
  });

  it('rejects source a single-# Swift raw string cannot carry', () => {
    expect(() => assertEmbeddable('x\n')).not.toThrow();
    expect(() => assertEmbeddable('x """# \n')).toThrow(/raw-string terminator/);
    expect(() => assertEmbeddable('x \\#(y) \n')).toThrow(/interpolate/);
    expect(() => assertEmbeddable('no trailing newline')).toThrow(/newline/);
  });
});

// ── b. client <-> shim parity ───────────────────────────────────────────────

describe('client <-> shim method parity', () => {
  const wrappers = shimWrappers();
  const invoked = shimInvokedMethods();
  const calls = clientCallMethods();
  const subscriptions = clientSubscriptionMethods();

  it('parses every side of the boundary', () => {
    expect(wrappers.size, 'no window.freeplayer wrappers parsed').toBeGreaterThan(50);
    expect(invoked.size, 'no api._invoke() targets parsed').toBeGreaterThan(50);
    expect(calls.size, 'no client call() methods parsed').toBeGreaterThan(40);
    expect(subscriptions.size, 'no bridge push channels parsed').toBeGreaterThan(1);
  });

  it('exposes every method the renderer calls', () => {
    const missing = [...calls].filter((name) => !wrappers.has(name));
    expect(missing).toEqual([]);
  });

  it('exposes every callback channel the renderer subscribes to', () => {
    const missing = [...subscriptions].filter((name) => !wrappers.has(name));
    expect(missing).toEqual([]);
  });

  it('keeps single-value wrappers wrapping and callbacks slot-only', () => {
    // src/core/client.js passes PRIMITIVES for these; the wrapper is the one
    // place that builds the native payload. Handing it an object nests twice.
    expect(wrappers.get('sendPlaybackState')).toMatchObject({ arity: 1 });
    expect(shim).toMatch(/_invoke\('sendPlaybackState', \{ isPlaying: isPlaying \}\)/);
    expect(shim).toMatch(/_invoke\('setAppearance', \{ dark: dark \}\)/);
    for (const name of ['onMediaKey', 'onPlaybackControl', 'onEqChange']) {
      expect(wrappers.get(name), `${name} must exist`).toBeTruthy();
      expect(wrappers.get(name).target, `${name} must not call native`).toBeNull();
      expect(wrappers.get(name).slot, `${name} must assign a window slot`).toBeTruthy();
    }
  });
});

// ── c. every wrapper is answerable by the hosts ─────────────────────────────

describe('wrapper surface served by the core + devhost', () => {
  const wrappers = shimWrappers();
  const core = coreRegisteredMethods();
  const devhost = devhostHandledMethods();
  const allowed = new Set([...core, ...devhost]);

  it('parses the native method registries', () => {
    expect(core.size, 'no core dispatcher methods parsed').toBeGreaterThan(40);
    expect(devhost.size, 'no devhost host methods parsed').toBeGreaterThan(10);
  });

  it('every wrapper target is core-owned or explicitly handled by the devhost', () => {
    const missing = [...wrappers.entries()]
      .filter(([, wrapper]) => wrapper.target)
      .filter(([, wrapper]) => !allowed.has(wrapper.target))
      .map(([name, wrapper]) => `${name} -> ${wrapper.target}`);
    expect(missing).toEqual([]);
  });

  it('every method the shim invokes is in the same allowed set', () => {
    const missing = [...shimInvokedMethods()].filter((name) => !allowed.has(name));
    expect(missing).toEqual([]);
  });

  it('the devhost consumes the shared file instead of carrying an inline copy', () => {
    const transport = read('core/tools/devhost/bridge_transport.cpp');
    const main = read('core/tools/devhost/main.cpp');
    // No wrapper definitions may live in C++ any more.
    expect(transport).not.toMatch(/api\._invoke/);
    expect(transport).not.toMatch(/importDialog: function/);
    // The devhost reads the one JS file at process start...
    expect(main).toMatch(/--shim/);
    expect(main).toMatch(/core\/bridge\/fp-shim\.js/);
    expect(transport).toMatch(/shimSource_/);
    // ...and serves only its host prelude around it.
    expect(transport).toMatch(/window\.__FP_HTTP_BRIDGE/);
    expect(transport).toMatch(/window\.__FP_SHELL/);
  });

  it('the shim does not define the host config it must only read', () => {
    // Hosts own __FP_SHELL (platformId/capabilities/mediaBase). The shim may
    // read it but a write here would clobber the devhost's prelude. The header
    // comment shows the prelude shape (` *   window.__FP_SHELL = {...}`), so
    // the pattern only matches a real assignment statement at line start.
    expect(shim).not.toMatch(/^\s*(?:W|window)\.__FP_SHELL\s*=[^=]/m);
    expect(shim).toMatch(/__FP_HTTP_BRIDGE/);
  });
});

// ── d. drag selectors + event slots vs. the app ─────────────────────────────

describe('drag shim and event slots', () => {
  it('covers every CSS rule that declares an app-region drag', () => {
    const dragSel = /var DRAG_SEL = '([^']+)'/.exec(shim);
    expect(dragSel, 'DRAG_SEL not found in the shim').toBeTruthy();
    const dragSelectors = new Set(
      dragSel![1].split(',').map((part) => part.trim()).filter(Boolean),
    );

    const blocks: string[] = [];
    for (const rel of ['web/styles/sidebar.css', 'web/styles/main-content.css']) {
      const css = read(rel);
      for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
        if (!/-webkit-app-region:\s*drag\b/.test(m[2])) continue;
        for (const selector of m[1].split(',')) {
          const cls = /\.([\w-]+)\s*$/.exec(selector.trim());
          if (cls) blocks.push(`.${cls[1]}`);
        }
      }
    }
    expect(blocks.length, 'no -webkit-app-region: drag rules found').toBeGreaterThan(1);
    const missing = [...new Set(blocks)].filter((selector) => !dragSelectors.has(selector));
    expect(missing, 'CSS drag regions the shim does not map').toEqual([]);
  });

  it('keeps the no-drag exclusions that make controls clickable', () => {
    for (const selector of ['button', 'input', 'textarea', 'select', 'a', '[contenteditable]']) {
      expect(shim, `NO_DRAG_SEL is missing ${selector}`).toMatch(
        new RegExp(`NO_DRAG_SEL[\\s\\S]*${selector.replace(/[[\]]/g, '\\$&')}`),
      );
    }
  });

  it('posts the same __dragStart payload shape', () => {
    expect(shim).toMatch(/sendRaw\('__dragStart', \[e\.screenX, e\.screenY\]\)/);
  });

  it('routes each native push helper to its documented slot', () => {
    expect(shim).toMatch(/api\._pushControl = function \(action\)[\s\S]*?__freeplayerPlaybackHandler/);
    expect(shim).toMatch(/api\._pushMediaKey = function \(action\)[\s\S]*?__freeplayerMediaKeyHandler/);
    expect(shim).toMatch(/api\._pushEq = function \(state\)[\s\S]*?__freeplayerEqHandler/);
    // The client's subscription names are the wrappers that assign those slots.
    const wrappers = shimWrappers();
    const slotOf = (name) => wrappers.get(name)?.slot;
    expect(slotOf('onPlaybackControl')).toBe('__freeplayerPlaybackHandler');
    expect(slotOf('onMediaKey')).toBe('__freeplayerMediaKeyHandler');
    expect(slotOf('onEqChange')).toBe('__freeplayerEqHandler');
  });
});

// ── runtime transport matrix (executes the shim in a sandbox) ───────────────
//
// The source scans above prove the surface exists; these execute the real file
// against fake host objects, so a broken transport branch (or a promise that
// never settles) fails here instead of only in a GUI smoke run.

function makeWindow(overrides) {
  const listeners = {};
  const win = Object.assign({
    addEventListener(type, cb) {
      (listeners[type] = listeners[type] || []).push(cb);
    },
    removeEventListener() {},
  }, overrides);
  return { win, listeners };
}

/** Execute the shim as a classic script with the given (fake) host objects. */
function runShim(win, fetchImpl) {
  const document = { addEventListener() {} };
  const fakeConsole = { log() {}, warn() {}, error() {}, info() {} };
  new Function('window', 'document', 'console', 'fetch', shim)(
    win, document, fakeConsole, fetchImpl);
  return { win, document, console: fakeConsole };
}

describe('transport matrix', () => {
  it('webkit: posts {id,method,args} and settles via _resolve / _reject', async () => {
    const posts: unknown[] = [];
    const { win } = makeWindow({
      webkit: { messageHandlers: { freeplayer: { postMessage: (message) => posts.push(message) } } },
    });
    runShim(win, () => Promise.reject(new Error('http must never be used on webkit')));

    // The document-start handshake is the first message.
    expect(posts[0]).toMatchObject({ id: 0, method: '__ready', args: [] });

    const tracks = win.freeplayer.getTracks({ search: 'moon' });
    expect(posts[1]).toMatchObject({
      id: 1, method: 'getTracks', args: [{ search: 'moon' }],
    });
    win.freeplayer._resolve(1, [{ id: 7 }]);
    await expect(tracks).resolves.toEqual([{ id: 7 }]);

    const track = win.freeplayer.getTrack(7);
    win.freeplayer._reject(2, 'missing track');
    await expect(track).rejects.toThrow('missing track');

    // Single-value wrappers keep their implicit wrapping convention.
    const state = win.freeplayer.sendPlaybackState(true);
    expect(posts[3]).toMatchObject({
      method: 'sendPlaybackState', args: [{ isPlaying: true }],
    });
    win.freeplayer._resolve(3, true);
    await expect(state).resolves.toBe(true);
  });

  it('http: POSTs {method,args} and settles from {json} / {error}', async () => {
    const calls: Array<{ url: string; init: { method?: string; body: string } }> = [];
    let reply: { json?: number; error?: string } = { json: 42 };
    const fetchImpl = (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ json: () => Promise.resolve(reply) });
    };
    const shell = { platformId: 'devhost', mediaBase: 'http://h/tok/media?path=' };
    const { win } = makeWindow({
      __FP_HTTP_BRIDGE: 'http://127.0.0.1:9/tok/__fp_bridge',
      __FP_SHELL: shell,
    });
    runShim(win, fetchImpl);

    // __ready is a fire-and-forget POST too.
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].init.body)).toEqual({ method: '__ready', args: [] });

    await expect(win.freeplayer.getTrackCount()).resolves.toBe(42);
    expect(calls[1].url).toBe('http://127.0.0.1:9/tok/__fp_bridge');
    expect(calls[1].init.method).toBe('POST');
    expect(JSON.parse(calls[1].init.body)).toEqual({ method: 'getTrackCount', args: [] });

    reply = { error: 'core said no' };
    await expect(win.freeplayer.getTrackCount()).rejects.toThrow('core said no');

    // The host owns __FP_SHELL; the shim must pass it through untouched.
    expect(win.__FP_SHELL).toBe(shell);
  });

  it('http: a transport failure rejects the pending promise', async () => {
    const { win } = makeWindow({ __FP_HTTP_BRIDGE: 'http://127.0.0.1:9/tok/__fp_bridge' });
    runShim(win, () => Promise.reject(new Error('connection refused')));
    await expect(win.freeplayer.getTrackCount()).rejects.toThrow('connection refused');
  });

  it('chrome.webview: replies over the message channel ({id,json,error})', async () => {
    const posts: unknown[] = [];
    let onMessage: ((event: { data: unknown }) => void) | null = null;
    const webview = {
      postMessage: (message) => posts.push(message),
      addEventListener(type, cb) {
        if (type === 'message') onMessage = cb;
      },
    };
    const { win } = makeWindow({ chrome: { webview } });
    runShim(win, () => Promise.reject(new Error('http must never be used for chrome.webview')));
    expect(onMessage, 'chrome.webview message listener was not installed').toBeTruthy();

    const objectReply = win.freeplayer.getTrack(3);
    expect(posts[1]).toMatchObject({ id: 1, method: 'getTrack', args: [3] });
    onMessage!({ data: { id: 1, json: { id: 3 } } });
    await expect(objectReply).resolves.toEqual({ id: 3 });

    const stringReply = win.freeplayer.getTrack(4);
    onMessage!({ data: JSON.stringify({ id: 2, json: { id: 4 } }) });
    await expect(stringReply).resolves.toEqual({ id: 4 });

    const failure = win.freeplayer.getTrack(5);
    onMessage!({ data: { id: 3, error: 'denied' } });
    await expect(failure).rejects.toThrow('denied');
  });

  it('android: postMessage(JSON) + global __fpResolve(id, json, error)', async () => {
    const posts: string[] = [];
    const { win } = makeWindow({ __FPAndroid: { postMessage: (message) => posts.push(message) } });
    runShim(win, () => Promise.reject(new Error('http must never be used for android')));
    expect(JSON.parse(posts[0])).toMatchObject({ id: 0, method: '__ready', args: [] });

    const track = win.freeplayer.getTrack(9);
    expect(JSON.parse(posts[1])).toMatchObject({ id: 1, method: 'getTrack', args: [9] });
    win.__fpResolve(1, JSON.stringify({ id: 9 }), null);
    await expect(track).resolves.toEqual({ id: 9 });

    const failure = win.freeplayer.getTrack(10);
    win.__fpResolve(2, null, 'android says no');
    await expect(failure).rejects.toThrow('android says no');
  });

  it('webkit wins over the http config, and no transport rejects clearly', async () => {
    const posts: unknown[] = [];
    let httpCalls = 0;
    const { win } = makeWindow({
      webkit: { messageHandlers: { freeplayer: { postMessage: (message) => posts.push(message) } } },
      __FP_HTTP_BRIDGE: 'http://127.0.0.1:9/tok/__fp_bridge',
    });
    runShim(win, () => { httpCalls += 1; return Promise.reject(new Error('unused')); });
    expect(posts.length).toBeGreaterThan(0);
    expect(httpCalls).toBe(0);

    const bare = makeWindow({}).win;
    runShim(bare, () => Promise.reject(new Error('unused')));
    await expect(bare.freeplayer.getTracks()).rejects.toThrow(/native bridge unavailable/);
  });
});
