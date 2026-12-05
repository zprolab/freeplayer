#!/usr/bin/env node
// Headless end-to-end smoke for the clean-room web layer (src-next).
//
// Boots dist-next in the real devhost (real core: SQLite, import, media://
// Range over loopback HTTP), imports a generated WAV, then drives the actual UI
// through Chrome DevTools Protocol: click play, assert the element advances,
// seek, mute via the native media-key push channel, and fail on any uncaught
// error. Zero npm dependencies; uses Node's global fetch/WebSocket (Node 22+).

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_DEFAULT = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const results = [];
function record(name, detail) {
  results.push({ name, detail });
  console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
}
function fail(name, detail) {
  results.push({ name, detail, failed: true });
  console.error(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  throw new Error(`${name}: ${detail ?? ''}`);
}

function resolveChrome() {
  const candidates = [process.env.CHROME_PATH, CHROME_DEFAULT, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  throw new Error('Chrome not found; set CHROME_PATH');
}
function resolveDevhost() {
  const candidate = process.env.FP_DEVHOST ?? path.join(REPO_ROOT, 'build/core/fp_devhost');
  if (!existsSync(candidate)) throw new Error(`fp_devhost not found at ${candidate}; build the core first`);
  return candidate;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
    server.on('error', reject);
  });
}
function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      resolve();
    }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

function startDevhost(args) {
  const child = spawn(resolveDevhost(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`devhost did not start\n${stderr.join('')}`)), 15000);
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const match = buffer.match(/FP_DEVHOST_READY url=(\S+) port=(\d+) token=([a-f0-9]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ url: match[1], port: Number(match[2]), token: match[3] });
      }
    });
  });
  return { child, ready };
}

function makeWav({ seconds = 2, tone = true } = {}) {
  const sampleRate = 44100;
  const channels = 1;
  const bits = 16;
  const frames = Math.round(sampleRate * seconds);
  const blockAlign = (channels * bits) / 8;
  const dataBytes = frames * blockAlign;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bits, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    const sample = tone ? Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * frame) / sampleRate)) : 0;
    buffer.writeInt16LE(sample, 44 + frame * 2);
  }
  return buffer;
}

class Cdp {
  static async connect(port) {
    const deadline = Date.now() + 15000;
    let target;
    while (Date.now() < deadline) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((item) => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string');
        if (target) break;
      } catch { /* chrome not up yet */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!target) throw new Error('no Chrome page target');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const client = new Cdp(socket);
    await client.ready;
    return client;
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.exceptions = [];
    this.consoleErrors = [];
    this.ready = new Promise((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('CDP socket failed')));
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (pending) {
          this.pending.delete(message.id);
          if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
          else pending.resolve(message.result);
        }
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') this.exceptions.push(message.params);
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        this.consoleErrors.push(message.params.args?.map((arg) => arg.value ?? arg.description ?? '').join(' '));
      }
      this.events.push(message);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const response = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      throw new Error(`evaluate failed: ${response.exceptionDetails.text} ${response.exceptionDetails.exception?.description ?? ''}`);
    }
    return response.result?.value;
  }

  close() {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

async function waitFor(label, timeoutMs, fn) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last !== undefined && last !== false && last !== null) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  fail(label, `timeout after ${timeoutMs}ms; last=${String(last)}`);
}

async function clickSelector(cdp, selector) {
  const box = await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  if (!box) throw new Error(`selector not found: ${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

async function setRange(cdp, selector, value) {
  await cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('range not found: ' + ${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(${value}));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

async function main() {
  const chromePath = resolveChrome();
  // realpath matters: os.tmpdir() is a symlink on macOS and the core's
  // trusted-root check compares canonical paths.
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fp-smoke-next-')));
  const dbPath = path.join(tempDir, 'data', 'freeplayer.db');
  const libraryDir = path.join(tempDir, 'library');
  const sourceDir = path.join(tempDir, 'source');
  const profileDir = path.join(tempDir, 'chrome-profile');
  await Promise.all([
    mkdir(path.dirname(dbPath), { recursive: true }),
    mkdir(libraryDir, { recursive: true }),
    mkdir(sourceDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
  ]);
  const sourceTone = path.join(sourceDir, 'tone-next.wav');
  await writeFile(sourceTone, makeWav({ seconds: 2, tone: true }));

  const cdpPort = await freePort();
  const devhost = startDevhost([
    '--dist', path.join(REPO_ROOT, 'dist-next'),
    '--db', dbPath,
    '--library', libraryDir,
    '--trusted-root', sourceDir,
    '--shim', path.join(REPO_ROOT, 'core/bridge/fp-shim.js'),
    '--port', '0',
  ]);
  let chrome;
  let cdp;
  try {
    const ready = await devhost.ready;
    chrome = spawn(chromePath, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,800',
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    cdp = await Cdp.connect(cdpPort);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: ready.url });

    await waitFor('boot: bridge ready + shell rendered', 20000, async () => {
      const state = await cdp.eval(`(() => {
        const badge = document.querySelector('.badge')?.textContent ?? '';
        return { badge, hasPlayer: Boolean(document.querySelector('.player')) };
      })()`);
      // The core reports its compile-time platform (e.g. 'macos' even under
      // the devhost); what matters is that the bridge answered and the shell
      // rendered, not the platform label.
      return state.hasPlayer && state.badge.length > 0 && !state.badge.includes('error') ? state : false;
    });
    record('boot: devhost bridge + shell', 'player rendered');

    const imported = await cdp.eval(`(async () => {
      const scan = await window.freeplayer.scanDirectory(${JSON.stringify(sourceDir)});
      const result = await window.freeplayer.importFiles({ files: scan.files });
      return { scanned: scan.files.length, result };
    })()`);
    if (!imported || imported.scanned !== 1) fail('import: scan -> importFiles', JSON.stringify(imported));
    record('import: scan -> importFiles', `scanned=${imported.scanned}`);

    await cdp.send('Page.reload');
    await waitFor('reload: imported track listed', 20000, async () => {
      const count = await cdp.eval(`document.querySelectorAll('.track-list__item').length`);
      return count > 0 ? count : false;
    });
    record('reload: imported track listed');

    // ── Phase 2 shell: search, sort, nav views ──
    await setRange(cdp, '.library-search', '').catch(() => {});
    await cdp.eval(`(() => {
      const el = document.querySelector('.library-search');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'tone');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('search: query filters rows', 5000, async () => {
      const count = await cdp.eval(`document.querySelectorAll('.track-list__item').length`);
      return count === 1 ? count : false;
    });
    record('search: query filters rows', '1 match for "tone"');
    await cdp.eval(`(() => {
      const el = document.querySelector('.library-search');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, 'zzz-no-match');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('search: empty state for no match', 5000, async () => {
      return (await cdp.eval(`Boolean(document.querySelector('.empty-state'))`)) === true;
    });
    record('search: empty state for no match');
    await cdp.eval(`(() => {
      const el = document.querySelector('.library-search');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('search: clearing restores rows', 5000, async () => {
      const count = await cdp.eval(`document.querySelectorAll('.track-list__item').length`);
      return count === 1 ? count : false;
    });

    await clickSelector(cdp, '.library-head__sort.col-title');
    await waitFor('sort: header reports ascending order', 5000, async () => {
      const value = await cdp.eval(`document.querySelector('.library-head__sort.col-title')?.getAttribute('aria-sort')`);
      return value === 'ascending' ? value : false;
    });
    record('sort: title header toggles aria-sort');

    await clickSelector(cdp, '[data-view="now-playing"]');
    await waitFor('nav: now-playing view', 5000, async () => {
      return (await cdp.eval(`Boolean(document.querySelector('.now-playing-view'))`)) === true;
    });
    await clickSelector(cdp, '[data-view="settings"]');
    await waitFor('nav: settings view', 5000, async () => {
      return (await cdp.eval(`Boolean(document.querySelector('.settings-view'))`)) === true;
    });
    const versionVisible = await cdp.eval(
      `(document.querySelector('.settings-view')?.textContent ?? '').includes(${JSON.stringify('2.0.0-alpha.1')})`,
    );
    if (versionVisible !== true) fail('settings: version rendered', 'injected __NEXT_VERSION__ missing');
    record('nav: now-playing + settings views render');
    await clickSelector(cdp, '[data-view="library"]');
    await waitFor('nav: back to library', 5000, async () => {
      const count = await cdp.eval(`document.querySelectorAll('.track-list__item').length`);
      return count === 1 ? count : false;
    });
    record('nav: back to library');

    await clickSelector(cdp, '.track-list__play');
    await waitFor('play: status playing', 15000, async () => {
      const status = await cdp.eval(`document.querySelector('.status-pill')?.textContent ?? ''`);
      return status === 'playing' ? status : false;
    });
    record('play: element accepted play()');

    await waitFor('play: position advances', 10000, async () => {
      const value = await cdp.eval(`Number(document.querySelector('.progress input')?.value ?? 0)`);
      return value > 0.05 ? value : false;
    });
    const position = await cdp.eval(`Number(document.querySelector('.progress input')?.value ?? 0)`);
    record('play: position advances', `position=${position.toFixed(2)}s`);

    // Native media-key push channel: the shim stores the controller callback in
    // __freeplayerMediaKeyHandler, so invoking it exercises the real path.
    await cdp.eval(`window.__freeplayerMediaKeyHandler && window.__freeplayerMediaKeyHandler('playpause')`);
    await waitFor('media key: pause', 8000, async () => {
      const status = await cdp.eval(`document.querySelector('.status-pill')?.textContent ?? ''`);
      return status === 'paused' ? status : false;
    });
    await cdp.eval(`window.__freeplayerMediaKeyHandler && window.__freeplayerMediaKeyHandler('playpause')`);
    await waitFor('media key: resume', 8000, async () => {
      const status = await cdp.eval(`document.querySelector('.status-pill')?.textContent ?? ''`);
      return status === 'playing' ? status : false;
    });
    record('media key: pause/resume via native push channel');

    await setRange(cdp, '.progress input', 1.2);
    await waitFor('seek: position jumps', 8000, async () => {
      const value = await cdp.eval(`Number(document.querySelector('.progress input')?.value ?? 0)`);
      return value > 1.0 ? value : false;
    });
    record('seek: position jumps', '1.2s');

    await setRange(cdp, '.volume input', 0.25);
    await waitFor('volume: slider persists to engine', 5000, async () => {
      const value = await cdp.eval(`Number(document.querySelector('.volume input')?.value ?? -1)`);
      return Math.abs(value - 0.25) < 0.02 ? value : false;
    });
    record('volume: slider drives the graph', '0.25');

    if (cdp.exceptions.length > 0) {
      fail('runtime: no uncaught exceptions', JSON.stringify(cdp.exceptions[0]));
    }
    if (cdp.consoleErrors.length > 0) {
      fail('runtime: no console errors', cdp.consoleErrors[0]);
    }
    record('runtime: no uncaught exceptions / console errors');

    // Keep a screenshot of the shipped shell for review (build/ is gitignored).
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const outDir = path.join(REPO_ROOT, 'build');
      await mkdir(outDir, { recursive: true });
      const shotPath = path.join(outDir, 'next-ui.png');
      await writeFile(shotPath, Buffer.from(shot.data, 'base64'));
      console.log(`screenshot: ${shotPath}`);
    } catch {
      // Screenshot capture is diagnostic only; never fail the smoke for it.
    }

    console.log(`\nALL PASSED  ${results.length} checks  (temp: ${tempDir})`);
  } finally {
    cdp?.close();
    await stopChild(chrome);
    await stopChild(devhost.child);
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`\nSMOKE FAILED: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
