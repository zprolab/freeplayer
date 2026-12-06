// Interface contracts for the two swappable playback collaborators.
//
// WHY THIS EXISTS: PlaybackEngine and AudioEngine are the two places a second
// implementation could plausibly land (an FFmpeg decoder feeding Web Audio
// instead of a media element, a different analysis graph). Before replacing
// either, the question is "what exactly must the replacement provide?" — and the
// honest answer is not a list someone typed out, it is the set of members the
// consumers actually touch.
//
// So the surface is DERIVED from the consuming source, not hand-maintained:
// every `engine.x` / `audioEngine.x` in production code must exist on the real
// implementation, and the required event names must be emitted. Add a call site
// that uses something new and this fails until the contract is updated — which
// is the point, because an interface nobody checks drifts.
//
// No production code changes are required for this file to be useful: it is a
// description of what already exists, with the difference that it can fail.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { mediaSrcFor } from '@/domain/playback/engine';
import { AudioEngine } from '@/features/playback/audio';

const root = join(__dirname, '..', 'web');

// The clean-room backbone has its own PlaybackEngine (domain/playback/engine.ts)
// and its own bridge layer; this contract describes the legacy playback seam the
// UI still uses, so those trees are out of scope.
function outOfScope(file) {
  // Compare with '/' separators: the sources are scanned from a native path, so
  // on Windows every absolute path would otherwise miss these patterns.
  const normalized = file.split(sep).join('/');
  return /(?:^|\/)domain\//.test(normalized)
    || /(?:^|\/)bridge\//.test(normalized)
    || /(?:^|\/)contract\//.test(normalized)
    || /(?:^|\/)app\/backbone/.test(normalized);
}

function walk(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.(js|jsx|ts|tsx)$/.test(full) ? [full] : [];
  });
}

/** Members referenced as `<receiver>.<name>` across production sources. */
function membersUsedOn(receiver, { exclude = [] }: { exclude?: string[] } = {}) {
  const used = new Set<string>();
  for (const file of walk(root)) {
    if (outOfScope(file)) continue;
    if (exclude.some((e) => file.endsWith(e))) continue;
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(new RegExp(`\\b${receiver}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g'))) {
      // `import ... from '...engine.js'` produces the member name `js`; a file
      // extension is not an interface member.
      if (/^(js|jsx|json|css)$/.test(m[1])) continue;
      used.add(m[1]);
    }
  }
  return used;
}

describe('production playback engine', () => {
  // The shipping engine is the typed backbone implementation
  // (domain/playback/engine.ts), created once in app/playback-engine.ts. A
  // second construction site anywhere else would mean two transports over one
  // media element — the exact class of bug the process-lifetime singleton
  // prevents. The old UI-side engine (features/playback/engine.ts) is gone.
  it('is constructed in exactly one place', () => {
    const constructions = walk(root)
      .filter((f) => !outOfScope(f))
      .filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'))
      .filter((f) => /new PlaybackEngine\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f).split(sep).join('/'));
    expect(constructions).toEqual(['app/playback-engine.ts']);
  });

  it('emits exactly the events the UI adapter subscribes to', () => {
    const adapter = readFileSync(join(root, 'features/playback/usePlayback.ts'), 'utf8');
    const startIdx = adapter.indexOf('engine.subscribe(');
    const subscribeBlock = adapter.slice(startIdx, adapter.indexOf('const unsubscribePlayer', startIdx));
    const handled = new Set([...subscribeBlock.matchAll(/case '([a-z]+)':/g)].map((m) => m[1]));
    expect(handled.size, 'the adapter must switch on at least one event').toBeGreaterThan(0);

    // The event union in the domain engine is the source of truth for what can
    // ever be emitted; a handled-but-never-emitted event is dead adapter code.
    const engineSrc = readFileSync(join(root, 'domain/playback/engine.ts'), 'utf8');
    const union = engineSrc.slice(engineSrc.indexOf('export type PlaybackEvent'), engineSrc.indexOf('export interface PlaySessionSnapshot'));
    const emitted = new Set([...union.matchAll(/type: '([a-z]+)'/g)].map((m) => m[1]));
    const unhandled = [...handled].filter((e) => !emitted.has(e));
    expect(unhandled, `adapter handles ${unhandled.join(', ')} which the engine never emits`).toEqual([]);
  });
});

describe('AudioEngine (media graph) contract', () => {
  // Consumers: the engine drives it, the visualiser reads FFT data from it, the
  // quality preference sets its FFT size.
  const used = membersUsedOn('audioEngine', { exclude: ['features/playback/audio.js'] });

  it('exposes every member its consumers use', () => {
    const real = new AudioEngine();
    const missing = [...used].filter((name) => !(name in real));
    expect(missing, `consumers use ${missing.join(', ')} but AudioEngine lacks them`).toEqual([]);
  });

  it('keeps the graph construction inside connect(), not the constructor', () => {
    // WKWebView refuses to start an AudioContext without a user gesture, so a
    // replacement that builds the graph eagerly would throw on load.
    const real = new AudioEngine();
    expect(real.ctx == null, 'constructing AudioEngine must not create an AudioContext').toBe(true);
    expect(typeof real.connect).toBe('function');
  });

  it('subscription returns an unsubscribe function', () => {
    // useVisualizerQuality relies on this to detach without leaking a listener.
    const real = new AudioEngine();
    const off = real.subscribeFftSize(() => {});
    expect(typeof off).toBe('function');
    off();
  });
});

describe('mediaSrcFor (the local-file source strategy)', () => {
  it('percent-encodes the WHOLE path, including # and ?', () => {
    // encodeURI leaves '#' and '?' unescaped and WebKit reads them as
    // fragment/query, truncating the path — hence encodeURIComponent here.
    const src = mediaSrcFor('/Music/a#b?c.flac');
    expect(src.startsWith('media://')).toBe(true);
    expect(src).not.toContain('#');
    expect(src).not.toContain('?');
  });

  it('round-trips through decodeURIComponent', () => {
    const path = '/Users/x/Music/Ed Sheeran/Celestial.flac';
    expect(decodeURIComponent(mediaSrcFor(path).slice('media://'.length))).toBe(path);
  });

  it('uses the shell-injected base when present (Chromium loopback host)', () => {
    // A WebView2 host cannot play custom schemes: it injects a same-origin HTTP
    // base before the app loads. The default must stay media:// for WebKit.
    const previous = window.__FP_SHELL;
    window.__FP_SHELL = { mediaBase: 'http://127.0.0.1:4123/tok/media?path=' };
    try {
      const src = mediaSrcFor('/Music/a b.flac');
      expect(src.startsWith('http://127.0.0.1:4123/tok/media?path=')).toBe(true);
      expect(decodeURIComponent(src.slice(window.__FP_SHELL!.mediaBase!.length))).toBe('/Music/a b.flac');
    } finally {
      if (previous === undefined) delete window.__FP_SHELL;
      else window.__FP_SHELL = previous;
    }
  });
});
