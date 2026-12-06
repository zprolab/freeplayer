#!/usr/bin/env node
// FreePlayer — headless end-to-end smoke test.
//
// Drives the real renderer bundle (dist/) inside headless Chrome against
// `fp_devhost`, the C++ headless host that serves the bundle + media over a
// same-origin loopback HTTP origin and answers `window.freeplayer` calls by
// invoking the portable core (`fpcore`) through its C ABI.
//
// This is the acceptance test for the Chromium transport: it is the only place
// where the page, the injected bridge, the core, SQLite, the import pipeline and
// `<audio>` over HTTP range requests all run together without a GUI.
//
// Requirements (checked up front, never installed implicitly):
//   * dist/index.html + dist/assets/*.js   -> `pnpm build`
//   * fp_devhost binary                    -> cmake -S core -B build/smoke -DFP_BUILD_TESTS=OFF
//                                             cmake --build build/smoke --target fp_devhost
//     FP_DEVHOST=/path/to/fp_devhost overrides the search.
//   * Google Chrome (CHROME_PATH overrides the default macOS path).
//
// Zero npm dependencies: Node 22+ has global fetch and Node 22+/26 has a global
// WebSocket, which is all the CDP client below needs.
//
// Chrome headless nuances handled here (they would otherwise make this flaky):
//   * `--autoplay-policy=no-user-gesture-required` (plus `userGesture: true` on
//     the Runtime.evaluate calls) so `<audio>.play()` and AudioContext.resume()
//     are allowed without a real user; headless Chrome has no audio device but
//     still advances the media clock, which is what the assertions use.
//   * `--remote-allow-origins=*` so a non-browser DevTools client can attach to
//     the WebSocket endpoint.
//   * The page's CSP is not weakened: the injected shim gets a per-response
//     nonce added to `script-src` by the dev host (see fp_devhost main.cpp).
//   * Chrome requests /favicon.ico at the origin root, where the dev host's
//     128-bit token rule correctly answers 403; that network log entry is the
//     only allowlisted console error (it is Chrome, not the app).
//
// Usage: node scripts/smoke-headless.mjs   (or `pnpm smoke:headless`)
// Exit code 0 only when every assertion passed.

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_DEFAULT = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEVHOST_CANDIDATES = ['build/smoke/fp_devhost', 'build/core/fp_devhost'];
const SCREENSHOT_PATH = path.join(REPO_ROOT, 'build', 'smoke-headless.png');
// The single platform-neutral bridge shim. The dev host reads it at process
// start (it is not compiled in), so the smoke run must always hand it the
// absolute path instead of relying on the devhost's cwd-relative default.
const SHIM_PATH = path.join(REPO_ROOT, 'core', 'bridge', 'fp-shim.js');
const CONTRACT_SCHEMA_PATH = path.join(REPO_ROOT, 'web', 'contract', 'generated', 'schema.json');

// Expected getStats() shape (the Stats view dereferences all of these).
const STATS_KEYS = ['totalTracks', 'totalDuration', 'totalPlays', 'uniqueTracks',
  'totalTime', 'uniqueTracksPlayed', 'topTracks', 'topArtists', 'dailyStats'];
// At least one navigation label must be visible (labels from src/ui/shell/Sidebar.jsx).
const NAV_LABELS = ['Library', 'Now Playing', 'Statistics', 'Settings', 'Playlists'];
const LRC_MARKER = 'Smoke baseline line';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── tiny assertion helpers ────────────────────────────────────────────────────

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertNumber(value, what) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${what}: expected a finite number, got ${JSON.stringify(value)}`);
  }
}

// ── generated contract validation ────────────────────────────────────────────
// The same manifest that generates the app's validators also verifies the REAL
// core's replies here: a shape the manifest does not describe fails the smoke.

const contract = JSON.parse(fs.readFileSync(CONTRACT_SCHEMA_PATH, 'utf8'));

function schemaOf(expr) {
  const optional = expr.endsWith('?');
  let clean = optional ? expr.slice(0, -1) : expr;
  const nullableMatch = clean.match(/\|\s*null$/);
  if (nullableMatch) clean = clean.slice(0, nullableMatch.index).trim();
  if (clean.endsWith('[]')) return { kind: 'array', item: schemaOf(clean.slice(0, -2)) };
  if (clean === 'number' || clean === 'string' || clean === 'boolean') return { kind: clean };
  if (clean === 'SettingValue') return { kind: 'settingValue' };
  return { kind: 'object', name: clean };
}

function validateContractValue(expr, value, pathLabel) {
  const spec = schemaOf(expr);
  if (spec.kind === 'settingValue') {
    assert(value === null || ['string', 'number', 'boolean'].includes(typeof value),
      `${pathLabel}: expected SettingValue, got ${JSON.stringify(value)}`);
    return;
  }
  if (value === null) {
    assert(/\|\s*null$/.test(expr), `${pathLabel}: unexpected null`);
    return;
  }
  if (spec.kind === 'number') {
    assertNumber(value, pathLabel);
    return;
  }
  if (spec.kind === 'string') {
    assert(typeof value === 'string', `${pathLabel}: expected string, got ${JSON.stringify(value)}`);
    return;
  }
  if (spec.kind === 'boolean') {
    assert(typeof value === 'boolean', `${pathLabel}: expected boolean, got ${JSON.stringify(value)}`);
    return;
  }
  if (spec.kind === 'array') {
    assert(Array.isArray(value), `${pathLabel}: expected array, got ${JSON.stringify(value)}`);
    value.forEach((entry, index) => validateContractValue(expr.slice(0, -2), entry, `${pathLabel}[${index}]`));
    return;
  }
  const schema = contract.schemas[spec.name];
  assert(schema, `${pathLabel}: manifest has no schema ${spec.name}`);
  assert(schema.type === 'object', `${pathLabel}: schema ${spec.name} is not an object`);
  assert(typeof value === 'object' && value !== null && !Array.isArray(value),
    `${pathLabel}: expected object, got ${JSON.stringify(value)}`);
  for (const [key, property] of Object.entries(schema.properties)) {
    const present = Object.prototype.hasOwnProperty.call(value, key);
    if (!present) {
      assert(property.endsWith('?') || property.includes('null'),
        `${pathLabel}.${key}: missing required key`);
      continue;
    }
    validateContractValue(property, value[key], `${pathLabel}.${key}`);
  }
}

// ── prerequisites ─────────────────────────────────────────────────────────────

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveChrome() {
  // An explicit override that does not exist is a mistake, not a reason to
  // silently fall back to a different Chrome than the caller asked for.
  const override = process.env.CHROME_PATH;
  if (override) {
    if (!isFile(override)) throw new Error(`CHROME_PATH is set but is not a file: ${override}`);
    return override;
  }
  if (isFile(CHROME_DEFAULT)) return CHROME_DEFAULT;
  throw new Error(
    'Google Chrome not found. Install it, or set CHROME_PATH to the Chrome executable.\n' +
    `  tried: ${CHROME_DEFAULT}`,
  );
}

function resolveDevhost() {
  const override = process.env.FP_DEVHOST;
  if (override) {
    if (!isFile(override)) throw new Error(`FP_DEVHOST is set but is not a file: ${override}`);
    return override;
  }
  const candidates = DEVHOST_CANDIDATES.map((candidate) => path.join(REPO_ROOT, candidate));
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  throw new Error(
    'fp_devhost binary not found. Build it first:\n' +
    '  cmake -S core -B build/smoke -DFP_BUILD_TESTS=OFF\n' +
    '  cmake --build build/smoke --target fp_devhost\n' +
    'or set FP_DEVHOST to an existing binary.\n' +
    `  tried: ${candidates.join(', ')}`,
  );
}

function checkShim() {
  if (!isFile(SHIM_PATH)) {
    throw new Error(
      `the bridge shim is missing: ${SHIM_PATH}\n` +
      '  expected core/bridge/fp-shim.js (single source of truth for window.freeplayer)',
    );
  }
}

function checkDist() {
  const indexHtml = path.join(REPO_ROOT, 'dist', 'index.html');
  const assetsDir = path.join(REPO_ROOT, 'dist', 'assets');
  const hasBundle = fs.existsSync(indexHtml) && fs.existsSync(assetsDir) &&
    fs.readdirSync(assetsDir).some((name) => name.endsWith('.js'));
  if (!hasBundle) {
    throw new Error('dist/ is missing or incomplete. Build the renderer first:\n  pnpm build');
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ── test media fixtures ───────────────────────────────────────────────────────

/** Minimal 16-bit PCM mono WAV: 0.25 s of a 440 Hz tone, or silence. */
function makeWav({ tone }) {
  const sampleRate = 44100;
  const channels = 1;
  const bitsPerSample = 16;
  const durationSeconds = 0.25;
  const frames = Math.round(sampleRate * durationSeconds);
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = frames * blockAlign;
  const buffer = Buffer.alloc(44 + dataBytes);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);                 // fmt chunk size
  buffer.writeUInt16LE(1, 20);                  // PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  for (let frame = 0; frame < frames; frame += 1) {
    const sample = tone ? Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * frame) / sampleRate)) : 0;
    buffer.writeInt16LE(sample, 44 + frame * 2);
  }
  return buffer;
}

// ── child process helpers ─────────────────────────────────────────────────────

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolve();
    }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

function startDevhost(binary, args) {
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrLines = [];
  let stdoutBuffer = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        'fp_devhost did not print FP_DEVHOST_READY within 15 s.\n' +
        `stderr tail:\n${stderrLines.slice(-20).join('\n')}`,
      ));
    }, 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        newline = stdoutBuffer.indexOf('\n');
        if (!line.startsWith('FP_DEVHOST_READY')) continue;
        const info = Object.fromEntries(line.split(/\s+/).slice(1).map((pair) => {
          const eq = pair.indexOf('=');
          return eq < 0 ? [pair, ''] : [pair.slice(0, eq), pair.slice(eq + 1)];
        }));
        clearTimeout(timer);
        resolve(info);
      }
    });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(
        `fp_devhost exited early (code ${code}).\nstderr tail:\n${stderrLines.slice(-20).join('\n')}`,
      ));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) stderrLines.push(line.trim());
      }
      if (stderrLines.length > 500) stderrLines.splice(0, stderrLines.length - 500);
    });
  });
  return { child, ready, stderrLines };
}

function startChrome(binary, { port, userDataDir }) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-allow-origins=*',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--hide-scrollbars',
    '--window-size=1280,800',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const stderrLines = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) stderrLines.push(line.trim());
    }
    if (stderrLines.length > 500) stderrLines.splice(0, stderrLines.length - 500);
  });
  return { child, stderrLines };
}

async function waitForCdpPage(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page) return page;
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  throw new Error(`Chrome DevTools endpoint did not expose a page target: ${lastError?.message || 'timeout'}`);
}

// ── minimal CDP client (global WebSocket, no dependencies) ────────────────────

class CdpClient {
  constructor(webSocketUrl) {
    this.webSocketUrl = webSocketUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    const ws = new WebSocket(this.webSocketUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed to open')), { once: true });
    });
    ws.addEventListener('message', (event) => this.#onMessage(event.data));
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }

  #onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    const handlers = this.listeners.get(message.method);
    if (!handlers) return;
    for (const handler of handlers) {
      try { handler(message.params); } catch { /* event handlers must not break the client */ }
    }
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
  }

  close() {
    try { this.ws?.close(); } catch { /* already closed */ }
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const startedAt = performance.now();
  const results = [];
  const state = {
    bootOk: false,
    consoleErrors: [],
    pageErrors: [],
    chromeStderr: [],
    devhostStderr: [],
    // Everything the page reported that is not a known browser-chrome artefact.
    unexpectedErrors() {
      const errors = [
        ...this.consoleErrors,
        ...this.pageErrors.map((text) => ({ source: 'exception', text })),
      ];
      return errors.filter((entry) => !isBenignConsoleError(entry));
    },
  };

  let chrome = null;
  let devhost = null;
  let cdp = null;
  let tempDir = null;
  let readyInfo;
  let shim = null;

  const cleanup = async () => {
    if (cdp) cdp.close();
    await stopChild(chrome?.child);
    await stopChild(devhost?.child);
    if (tempDir) {
      try { await fsp.rm(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };

  const onSignal = () => {
    cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const runTest = async (name, fn) => {
    const testStart = performance.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, ms: performance.now() - testStart, detail });
    } catch (err) {
      results.push({ name, ok: false, ms: performance.now() - testStart, error: err?.message || String(err) });
    }
  };

  const evaluate = async (expression, { awaitPromise = true, userGesture = true } = {}) => {
    const response = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture,
      timeout: 60000,
    });
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      const description = details.exception?.description || details.text || 'unknown page error';
      throw new Error(`page evaluation failed: ${description}`);
    }
    return response.result?.value;
  };

  const waitFor = async (expression, { timeout = 20000, interval = 100 } = {}) => {
    const deadline = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        if (await evaluate(expression)) return true;
      } catch (err) {
        lastError = err;
      }
      await sleep(interval);
    }
    throw new Error(`timed out waiting for: ${expression}` +
      (lastError ? ` (last error: ${lastError.message})` : ''));
  };

  const requireBoot = () => {
    if (!state.bootOk) throw new Error('skipped: the app did not boot (see the boot test)');
  };

  try {
    // ── prerequisites ──────────────────────────────────────────────────────
    const chromePath = resolveChrome();
    const devhostPath = resolveDevhost();
    checkShim();
    checkDist();

    // ── temp workspace + fixtures ─────────────────────────────────────────
    // realpath matters: on macOS os.tmpdir() is /var/folders/... which is a
    // symlink to /private/var/...; the dev host canonicalises its paths (and the
    // core's trusted-root check compares them lexically), so the page and the
    // host must speak the canonical spelling or scanDirectory sees an
    // untrusted root.
    tempDir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'fp-smoke-')));
    const dbPath = path.join(tempDir, 'data', 'freeplayer.db');
    const libraryDir = path.join(tempDir, 'library');
    const sourceDir = path.join(tempDir, 'source');
    const chromeProfile = path.join(tempDir, 'chrome-profile');
    await Promise.all([
      fsp.mkdir(path.dirname(dbPath), { recursive: true }),
      fsp.mkdir(libraryDir, { recursive: true }),
      fsp.mkdir(sourceDir, { recursive: true }),
      fsp.mkdir(chromeProfile, { recursive: true }),
    ]);

    const toneSource = path.join(sourceDir, 'tone-a.wav');
    const silenceSource = path.join(sourceDir, 'silence-b.wav');
    const sourceLrc = path.join(sourceDir, 'tone-a.lrc');
    const lrcText = `[00:00.00]${LRC_MARKER}\n[00:01.00]Second line\n`;
    await fsp.writeFile(toneSource, makeWav({ tone: true }));
    await fsp.writeFile(silenceSource, makeWav({ tone: false }));
    await fsp.writeFile(sourceLrc, lrcText);

    // The import baseline policy matches the shipped shell: a `.lrc` becomes the
    // track's lyrics when it sits next to the (imported) library file — a
    // sidecar in the picker's source folder is not copied by import. Seed the
    // album directory the import will land in, so the test exercises the real
    // "sidecar next to the library file" baseline the core records, instead of
    // hand-setting lrc_path afterwards.
    const albumDir = path.join(libraryDir, 'Unknown Artist', 'Unknown Album');
    await fsp.mkdir(albumDir, { recursive: true });
    const seededLrc = path.join(albumDir, 'tone-a.lrc');
    await fsp.copyFile(sourceLrc, seededLrc);

    // ── start the dev host ─────────────────────────────────────────────────
    devhost = startDevhost(devhostPath, [
      '--dist', path.join(REPO_ROOT, 'dist'),
      '--db', dbPath,
      '--library', libraryDir,
      '--trusted-root', sourceDir,
      '--shim', SHIM_PATH,
      '--port', '0',
    ]);
    readyInfo = await devhost.ready;
    state.devhostStderr = devhost.stderrLines;
    assert(readyInfo.url && readyInfo.port && readyInfo.token, 'FP_DEVHOST_READY is missing url/port/token');
    assert(readyInfo.url.endsWith('/index.html'), `unexpected ready url: ${readyInfo.url}`);
    const origin = `http://127.0.0.1:${readyInfo.port}`;
    const pageUrl = readyInfo.url;
    const expectedMediaBase = `${origin}/${readyInfo.token}/media?path=`;

    // ── start Chrome + attach CDP ──────────────────────────────────────────
    const cdpPort = await freePort();
    chrome = startChrome(chromePath, { port: cdpPort, userDataDir: chromeProfile });
    const pageTarget = await waitForCdpPage(cdpPort);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await Promise.all([
      cdp.send('Page.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Log.enable'),
    ]);

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type !== 'error') return;
      state.consoleErrors.push({
        source: 'console',
        text: (params.args || []).map((arg) => (arg.value !== undefined ? String(arg.value)
          : arg.description || arg.type || '')).join(' '),
      });
    });
    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails } = {}) => {
      state.pageErrors.push(exceptionDetails?.exception?.description
        || exceptionDetails?.text || 'unknown exception');
    });
    cdp.on('Log.entryAdded', ({ entry } = {}) => {
      if (!entry || entry.level !== 'error') return;
      state.consoleErrors.push({ source: 'log', text: entry.text || '', url: entry.url || '' });
    });

    await cdp.send('Page.navigate', { url: pageUrl });

    // ── tests ──────────────────────────────────────────────────────────────
    await runTest('boot: bundle + shell config + bridge, no uncaught errors', async () => {
      // #root non-empty means the module bundle executed and React mounted.
      await waitFor(`!document.querySelector('#root') ? false : document.querySelector('#root').children.length > 0`);
      // The sidebar label only appears once the app's async setup check finished.
      await waitFor(`document.body.innerText.includes('Library')`, { timeout: 20000 });
      shim = await evaluate(`(() => ({
        platformId: window.__FP_SHELL && window.__FP_SHELL.platformId,
        mediaBase: window.__FP_SHELL && window.__FP_SHELL.mediaBase,
        bridgeType: typeof window.freeplayer,
        apiMethods: Object.keys(window.freeplayer || {}).filter((key) => key[0] !== '_').length,
        rootChildren: document.querySelector('#root').children.length,
      }))()`);
      assertEqual(shim.bridgeType, 'object', 'window.freeplayer type');
      assertEqual(shim.platformId, 'devhost', 'window.__FP_SHELL.platformId');
      assertEqual(shim.mediaBase, expectedMediaBase, 'window.__FP_SHELL.mediaBase');
      assert(shim.apiMethods >= 57, `window.freeplayer exposes only ${shim.apiMethods} methods`);
      assert(shim.rootChildren > 0, 'React root has no children');

      // The token really is required: the same route without it is refused.
      const denied = await fetch(`${origin}/index.html`);
      assertEqual(denied.status, 403, 'GET /index.html without token');

      // Let boot-time async work settle before judging console errors.
      await sleep(300);
      state.bootOk = true;
      const unexpected = state.unexpectedErrors().slice(0, 10);
      assert(unexpected.length === 0,
        `boot logged errors:\n${unexpected.map((e) => `  [${e.source}] ${e.text}`).join('\n')}`);
      return `${shim.apiMethods} bridge methods, platformId=${shim.platformId}`;
    });

    await runTest('bridge: settings round-trip, setup, playlist, stats shape', async () => {
      requireBoot();
      const data = await evaluate(`(async () => {
        const fp = window.freeplayer;
        const setResult = await fp.setSetting({ key: 'volume', value: '0.42' });
        const getResult = await fp.getSetting('volume');
        const setup = await fp.isSetup();
        const playlistId = await fp.createPlaylist({ name: 'Smoke Playlist', description: 'created by smoke-headless' });
        const playlists = await fp.getPlaylists();
        const stats = await fp.getStats('plays');
        const trackCount = await fp.getTrackCount();
        const platform = await fp.getPlatform();
        return { setResult, getResult, setup, playlistId, playlists, stats, trackCount, platform };
      })()`);
      assertEqual(data.setResult, true, 'setSetting(volume)');
      assertEqual(data.getResult, '0.42', 'getSetting(volume) round-trip');
      assertEqual(data.setup?.setup, true, 'isSetup().setup');
      assertEqual(data.setup?.libraryDir, libraryDir, 'isSetup().libraryDir');
      assertNumber(data.playlistId, 'createPlaylist() rowid');
      assert(data.playlistId > 0, `createPlaylist() returned ${data.playlistId}`);
      assert(Array.isArray(data.playlists), 'getPlaylists() is not an array');
      assert(data.playlists.some((row) => row.id === data.playlistId && row.name === 'Smoke Playlist'),
        'getPlaylists() does not contain the created playlist');
      assert(data.stats && typeof data.stats === 'object' && !Array.isArray(data.stats),
        `getStats() is not an object: ${JSON.stringify(data.stats)}`);
      for (const key of STATS_KEYS) {
        assert(Object.prototype.hasOwnProperty.call(data.stats || {}, key), `getStats() is missing ${key}`);
      }
      assertEqual(data.trackCount, 0, 'getTrackCount() before import');
      assertEqual(data.platform, 'macos', 'getPlatform()');
      return `playlist #${data.playlistId}, ${STATS_KEYS.length} stats keys`;
    });

    await runTest('import: scan -> importFiles -> library rows -> lrc baseline', async () => {
      requireBoot();
      const data = await evaluate(`(async () => {
        const fp = window.freeplayer;
        const scan = await fp.scanDirectory(${JSON.stringify(sourceDir)});
        const files = Array.isArray(scan) ? scan : (scan && scan.files) || [];
        const importResult = await fp.importFiles({ files });
        const tracks = await fp.getTracks({ search: '', sortBy: 'imported_at', sortDir: 'DESC' });
        return { scan, files, importResult, tracks };
      })()`);

      assert(data.scan && !Array.isArray(data.scan), 'scanDirectory() did not return {files,truncated}');
      assertEqual(data.scan.truncated, false, 'scanDirectory().truncated');
      assertEqual(data.files.length, 2, 'scanDirectory() file count');
      assert(data.files.every((file) => file.endsWith('.wav')), `unexpected scan result: ${JSON.stringify(data.files)}`);
      assert(data.files.every((file) => file.startsWith(sourceDir)), 'scanned files are outside the trusted root');

      assert(data.importResult && typeof data.importResult === 'object', 'importFiles() returned no object');
      assertEqual(data.importResult.imported, 2, 'importFiles().imported');
      const importErrors = Array.isArray(data.importResult.errors) ? data.importResult.errors : [];
      assert(importErrors.length === 0, `importFiles() reported errors: ${JSON.stringify(importErrors)}`);

      // Portability (schema v2): tracks.db stores paths RELATIVE to the
      // library root while the bridge keeps returning absolute ones, so the
      // same library opens on another OS. This is the end-to-end version of
      // core/tests/library_stored_paths_test.cpp.
      const { DatabaseSync } = await import('node:sqlite');
      const tracksDb = new DatabaseSync(path.join(libraryDir, 'tracks.db'));
      try {
        const storedRows = tracksDb
          .prepare('SELECT file_path, cover_path, lrc_path FROM tracks ORDER BY id')
          .all();
        assertEqual(storedRows.length, 2, 'tracks.db row count');
        for (const row of storedRows) {
          assert(typeof row.file_path === 'string' && row.file_path.length > 0,
            'stored file_path is empty');
          assert(!path.isAbsolute(row.file_path) && !row.file_path.includes('\\'),
            `stored file_path is not portable: ${row.file_path}`);
          assert(row.file_path.startsWith('Unknown Artist/'),
            `stored file_path is not relative to the library: ${row.file_path}`);
        }
      } finally {
        tracksDb.close();
      }

      assert(Array.isArray(data.tracks), 'getTracks() did not return an array');
      assertEqual(data.tracks.length, 2, 'getTracks() row count');
      for (const track of data.tracks) {
        assertNumber(track.duration, `track ${track.id} duration`);
        assert(track.duration > 0, `track ${track.id} has duration ${track.duration}`);
        assert(typeof track.file_path === 'string' && path.isAbsolute(track.file_path),
          `track ${track.id} has no absolute file_path`);
        assert(track.file_path.startsWith(`${libraryDir}/Unknown Artist/`),
          `track ${track.id} was not imported under <library>/Unknown Artist: ${track.file_path}`);
        assert(fs.existsSync(track.file_path), `imported file is missing on disk: ${track.file_path}`);
        assert(fs.statSync(track.file_path).size > 0, `imported file is empty: ${track.file_path}`);
      }

      const toneTrack = data.tracks.find((track) => track.file_path.endsWith('tone-a.wav'));
      assert(toneTrack, 'the 440 Hz tone track is missing from getTracks()');
      assert(toneTrack.lrc_path, 'the .lrc baseline was not recorded on the imported track');
      assertEqual(toneTrack.lyrics_source, 'sidecar', 'imported track lyrics_source');

      const lrc = await evaluate(`window.freeplayer.getLrc(${JSON.stringify(toneTrack.id)})`);
      assert(lrc && typeof lrc === 'object', 'getLrc() returned no object');
      assertEqual(lrc.path, toneTrack.lrc_path, 'getLrc().path');
      assert(typeof lrc.content === 'string' && lrc.content.includes(LRC_MARKER),
        `getLrc().content does not contain the fixture line: ${JSON.stringify(lrc.content)}`);
      assertEqual(lrc.source, 'sidecar', 'getLrc().source');

      state.toneTrack = toneTrack;
      state.tracks = data.tracks;
      return `${data.files.length} scanned, ${data.importResult.imported} imported, lrc=${lrc.path}`;
    });

    await runTest('contract: real-core replies match the generated manifest schemas', async () => {
      requireBoot();
      const replies = await evaluate(`(async () => {
        const fp = window.freeplayer;
        const playlists = await fp.getPlaylists();
        const playlistId = playlists.length > 0 ? playlists[0].id : null;
        const tracks = await fp.getTracks({ search: '', sortBy: 'imported_at', sortDir: 'DESC' });
        const first = tracks[0] ?? null;
        return {
          getStats: await fp.getStats('plays'),
          getSetting: await fp.getSetting('volume'),
          setSetting: await fp.setSetting({ key: 'volume', value: '0.42' }),
          getTrackCount: await fp.getTrackCount(),
          getTotalDuration: await fp.getTotalDuration(),
          getTracks: tracks,
          getTrack: first === null ? null : await fp.getTrack(first.id),
          getPlaylists: playlists,
          getPlaylistTracks: playlistId === null ? [] : await fp.getPlaylistTracks(playlistId),
          getEqState: await fp.getEqState(),
          scanDirectory: await fp.scanDirectory(${JSON.stringify(sourceDir)}),
          importFiles: await fp.importFiles({ files: [] }),
          isSetup: await fp.isSetup(),
          getPlatform: await fp.getPlatform(),
          getPlayHistory: await fp.getPlayHistory(30),
          loudnessStatus: await fp.loudnessStatus(),
          getCover: await fp.getCover(first === null ? '' : (first.cover_path ?? '')),
        };
      })()`);
      for (const [method, expr] of Object.entries(contract.methods)) {
        assert(Object.prototype.hasOwnProperty.call(replies, method), `contract call ${method} missing`);
        validateContractValue(expr, replies[method], method);
      }
      return `${Object.keys(contract.methods).length} methods validated against the manifest`;
    });

    await runTest('reload: imported library + settings persist', async () => {
      requireBoot();
      assert(state.toneTrack, 'skipped: nothing was imported');
      // The test imported through the bridge directly, so the running React tree
      // never saw the new rows. Reloading proves the import survived in SQLite
      // and that the app's own boot path renders the library (this is also what
      // makes the screenshot below show the imported tracks).
      await cdp.send('Page.reload', {});
      await waitFor(`!document.querySelector('#root') ? false : document.querySelector('#root').children.length > 0`);
      await waitFor(`typeof window.freeplayer === 'object'`);
      await waitFor(`document.body.innerText.includes('Library')`);
      await waitFor(`document.body.innerText.includes('2 tracks')`, { timeout: 15000 });

      const persisted = await evaluate(`(async () => ({
        tracks: await window.freeplayer.getTracks({ search: '', sortBy: 'imported_at', sortDir: 'DESC' }),
        volume: await window.freeplayer.getSetting('volume'),
        playlists: await window.freeplayer.getPlaylists(),
        setup: await window.freeplayer.isSetup(),
      }))()`);
      assert(Array.isArray(persisted.tracks) && persisted.tracks.length === 2,
        `getTracks() after reload returned ${JSON.stringify(persisted.tracks?.length)} rows`);
      assertEqual(persisted.volume, '0.42', 'setting survived the reload');
      assert(Array.isArray(persisted.playlists) && persisted.playlists.some((row) => row.name === 'Smoke Playlist'),
        'playlist did not survive the reload');
      assertEqual(persisted.setup?.setup, true, 'isSetup() after reload');
      return '2 tracks + volume setting + playlist persisted';
    });

    await runTest('media: HTTP range + <audio> decode + analyser + seek', async () => {
      requireBoot();
      assert(state.toneTrack, 'skipped: no imported track to play');
      const trackPath = state.toneTrack.file_path;
      const mediaUrl = `${expectedMediaBase}${encodeURIComponent(trackPath)}`;
      const fileSize = fs.statSync(trackPath).size;

      // Server-level RFC 7233 check (deterministic, independent of Chrome's
      // internal buffering; the page test below proves the element path works).
      const rangeResponse = await fetch(mediaUrl, { headers: { Range: 'bytes=0-99' } });
      assertEqual(rangeResponse.status, 206, 'range request status');
      const contentRange = rangeResponse.headers.get('content-range');
      assertEqual(contentRange, `bytes 0-99/${fileSize}`, 'Content-Range header');
      assertEqual(rangeResponse.headers.get('accept-ranges'), 'bytes', 'Accept-Ranges header');
      const rangeBytes = new Uint8Array(await rangeResponse.arrayBuffer());
      assertEqual(rangeBytes.length, 100, 'range response body length');
      assertEqual(String.fromCharCode(...rangeBytes.slice(0, 4)), 'RIFF', 'range response body');
      const fullResponse = await fetch(mediaUrl);
      assertEqual(fullResponse.status, 200, 'full media GET status');
      assertEqual(fullResponse.headers.get('content-type'), 'audio/wav', 'media Content-Type');
      assertEqual(Number(fullResponse.headers.get('content-length')), fileSize, 'full media Content-Length');
      await fullResponse.arrayBuffer();

      // The page-side pipeline mirrors src/features/playback/audio.js:
      // <audio> -> MediaElementAudioSourceNode -> AnalyserNode -> destination.
      const media = await evaluate(`(async () => {
        const source = window.__FP_SHELL.mediaBase + encodeURIComponent(${JSON.stringify(trackPath)});
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const waitFor = async (predicate, budgetMs) => {
          const deadline = Date.now() + budgetMs;
          while (Date.now() < deadline) {
            if (predicate()) return true;
            await sleep(5);
          }
          return false;
        };
        const audio = new Audio();
        audio.preload = 'auto';
        audio.src = source;
        await audio.load();
        const metadata = await waitFor(() => audio.readyState >= 2, 5000);
        const context = new (window.AudioContext || window.webkitAudioContext)();
        await context.resume();
        const mediaSource = context.createMediaElementSource(audio);
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        mediaSource.connect(analyser);
        analyser.connect(context.destination);
        await audio.play();
        const advanced = await waitFor(() => audio.currentTime > 0.05, 5000);
        const bins = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        let maxBin = 0;
        for (let i = 0; i < bins.length; i += 1) if (bins[i] > maxBin) maxBin = bins[i];
        const beforeSeek = audio.currentTime;
        audio.currentTime = 0;
        const continued = await waitFor(
          () => audio.currentTime > 0.03 && !audio.paused && !audio.ended, 3000);
        const result = {
          metadata,
          duration: audio.duration,
          readyState: audio.readyState,
          advanced,
          maxBin,
          beforeSeek,
          afterSeek: audio.currentTime,
          continued,
          paused: audio.paused,
          ended: audio.ended,
          contextState: context.state,
          source,
        };
        audio.pause();
        return result;
      })()`);

      assertEqual(media.metadata, true, '<audio> never reached HAVE_CURRENT_DATA');
      assertNumber(media.duration, 'audio.duration');
      assert(media.duration > 0.2 && media.duration < 0.35,
        `audio.duration is ${media.duration}, expected ~0.25 s (WAV header duration)`);
      assertEqual(media.advanced, true, '<audio> currentTime never advanced (playback did not start)');
      assert(media.maxBin > 0, 'AnalyserNode returned an all-zero spectrum (media pipeline silent)');
      assertEqual(media.continued, true,
        `playback did not continue after seeking to 0 (paused=${media.paused}, ended=${media.ended})`);
      assert(media.afterSeek > 0.02, `currentTime after seek is ${media.afterSeek}`);
      return `duration=${media.duration.toFixed(3)}s maxBin=${media.maxBin} ` +
        `ctx=${media.contextState} seek=${media.beforeSeek.toFixed(3)}->${media.afterSeek.toFixed(3)}`;
    });

    await runTest('render: nav label + screenshot', async () => {
      requireBoot();
      const bodyText = await evaluate(`document.body.innerText`);
      const label = NAV_LABELS.find((candidate) => typeof bodyText === 'string' && bodyText.includes(candidate));
      assert(label, `no navigation label found in body text (want one of ${NAV_LABELS.join(', ')})`);

      const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const png = Buffer.from(screenshot.data, 'base64');
      await fsp.mkdir(path.dirname(SCREENSHOT_PATH), { recursive: true });
      await fsp.writeFile(SCREENSHOT_PATH, png);
      assert(png.length > 10 * 1024, `screenshot is only ${png.length} bytes (expected > 10 KB)`);
      return `label="${label}" screenshot=${Math.round(png.length / 1024)} KB`;
    });

    // ── console/page errors after all interaction ─────────────────────────
    await sleep(300);
    const unexpected = state.unexpectedErrors();
    if (unexpected.length > 0) {
      results.push({
        name: 'runtime: no console/page errors',
        ok: false,
        ms: 0,
        error: `${unexpected.length} uncaught page error(s) during the run`,
      });
    } else {
      results.push({ name: 'runtime: no console/page errors', ok: true, ms: 0, detail: 'clean' });
    }
  } catch (err) {
    results.push({ name: 'harness', ok: false, ms: 0, error: err?.stack || err?.message || String(err) });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    state.devhostStderr = devhost?.stderrLines || state.devhostStderr;
    state.chromeStderr = chrome?.stderrLines || [];
    await cleanup();
  }

  // ── report ────────────────────────────────────────────────────────────────
  const totalMs = performance.now() - startedAt;
  const failed = results.filter((result) => !result.ok);
  const nameWidth = Math.max(10, ...results.map((result) => result.name.length));
  console.log('\nFreePlayer headless smoke test');
  console.log('='.repeat(nameWidth + 34));
  for (const result of results) {
    const status = result.ok ? 'PASS' : 'FAIL';
    const timing = `${Math.round(result.ms).toString().padStart(5)} ms`;
    console.log(`${status}  ${result.name.padEnd(nameWidth)}  ${timing}  ${result.ok ? (result.detail || '') : ''}`);
  }
  console.log('='.repeat(nameWidth + 34));
  console.log(`${failed.length === 0 ? 'ALL PASSED' : `${failed.length} FAILED`} in ${(totalMs / 1000).toFixed(1)} s` +
    (results.find((result) => result.ok && result.name.startsWith('render')) ? `   screenshot: ${SCREENSHOT_PATH}` : ''));

  const printDiagnostics = (title, lines) => {
    if (!lines || lines.length === 0) return;
    console.log(`\n${title} (last ${Math.min(lines.length, 15)}):`);
    for (const line of lines.slice(-15)) console.log(`  ${line}`);
  };

  if (failed.length > 0) {
    console.log('\nFailure details:');
    for (const failure of failed) {
      console.log(`\n[${failure.name}]`);
      console.log(String(failure.error).split('\n').map((line) => `  ${line}`).join('\n'));
    }
    const errors = state.unexpectedErrors();
    if (errors.length > 0) {
      console.log(`\nCaptured console/page errors (${errors.length}):`);
      for (const entry of errors.slice(0, 15)) {
        console.log(`  [${entry.source}] ${entry.text}${entry.url ? ` (${entry.url})` : ''}`);
      }
    }
    printDiagnostics('fp_devhost stderr tail', devhost?.stderrLines || state.devhostStderr);
    printDiagnostics('Chrome stderr tail', chrome?.stderrLines || state.chromeStderr);
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

// Chrome itself requests /favicon.ico at the origin root, where the dev host's
// token rule (correctly) answers 403. Ignore network log entries for it: it is
// browser chrome, not application code, and the app never requests it.
function isBenignConsoleError(entry) {
  const text = entry.text || '';
  const url = entry.url || '';
  if (/favicon\.ico/.test(url)) return true;
  if (/favicon\.ico/.test(text)) return true;
  return false;
}

main().catch((err) => {
  console.error('smoke-headless harness failed:', err?.stack || err);
  process.exitCode = 1;
});
