// FreePlayer — generate the Swift bridge-shim constant from the single JS shim.
//
// `core/bridge/fp-shim.js` is the one copy of the `window.freeplayer` surface.
// The Apple hosts (macOS WKWebView, iPad/iPhone WKWebView) consume it through
// `WKUserScript(source: BridgeScript.source, …)`, so this script embeds the JS
// byte-for-byte in a Swift raw string:
//
//     enum BridgeScript { static let source = #"""<js>"""# }
//
// The symbol stays `BridgeScript` so AppDelegate.swift / Windows.swift /
// WebViewController.swift compile unchanged; only the file name is new.
//
// Usage:
//   node scripts/gen-bridge-shim.mjs            # (re)write the generated Swift
//   node scripts/gen-bridge-shim.mjs --check    # exit 1 when it is stale
//
// tests/bridgeShim.test.js runs the same renderer and asserts the committed
// file is current, so a JS-only edit can never silently desync the Apple host.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
export const SHIM_PATH = path.join(REPO_ROOT, 'core', 'bridge', 'fp-shim.js');
export const SWIFT_PATH = path.join(REPO_ROOT, 'core', 'src', 'platform', 'apple', 'shared', 'BridgeShim.swift');

const SWIFT_OPEN = '    static let source = #"""\n';
const SWIFT_CLOSE = '"""#';
const SWIFT_MARKER = 'static let source = #"""\n';

/** Repository text is LF; a Windows checkout with core.autocrlf may hand back
 * CRLF. Compare and generate in the LF normal form so `--check` agrees with CI. */
const normalizeEol = (text) => text.replace(/\r\n/g, '\n');

const HEADER = `// FreePlayer — injected renderer bridge script (host adapter).
//
// GENERATED FILE — DO NOT EDIT BY HAND.
// Source of truth: core/bridge/fp-shim.js
// Regenerate:      node scripts/gen-bridge-shim.mjs
//
// The renderer API surface, the transport abstraction, the event slots, the
// window-drag shim and the console hooks all live in the .js file so every host
// (Apple WebKit, the C++ devhost/Chromium path, future Win32/Android) consumes
// exactly one copy. This Swift constant only carries the same bytes into
// WKUserScript; \`enum BridgeScript\` is the symbol the macOS/iOS entry points
// already use, so wiring this file into the build is enough.
`;

/**
 * Reject source that a single-`#` Swift raw string cannot carry verbatim:
 * `"""#` would close the literal early and `\#(` is raw-string interpolation.
 */
export function assertEmbeddable(source, file = 'fp-shim.js') {
  const problems = [];
  if (source.includes(SWIFT_CLOSE)) {
    problems.push('contains the Swift raw-string terminator """#');
  }
  if (source.includes('\\#(')) {
    problems.push('contains \\#( which Swift would interpolate inside a raw string');
  }
  if (!source.endsWith('\n')) {
    problems.push('must end with a newline (the generated Swift literal is line based)');
  }
  if (problems.length > 0) {
    throw new Error(`${file} cannot be embedded in Swift unchanged: ${problems.join('; ')}`);
  }
}

/** The complete Swift file text for one shim source. */
export function renderSwift(source) {
  assertEmbeddable(source);
  return HEADER + '\n' + 'enum BridgeScript {\n' + SWIFT_OPEN + source + SWIFT_CLOSE + '\n}\n';
}

/** The JS text carried by a generated Swift file, or null when unparseable. */
export function extractSwiftSource(swift) {
  const text = normalizeEol(swift);
  const start = text.indexOf(SWIFT_MARKER);
  if (start < 0) return null;
  const bodyStart = start + SWIFT_MARKER.length;
  const close = text.lastIndexOf(SWIFT_CLOSE);
  if (close < bodyStart) return null;
  return text.slice(bodyStart, close);
}

function main(argv) {
  const check = argv.includes('--check');
  const source = normalizeEol(readFileSync(SHIM_PATH, 'utf8'));
  const expected = renderSwift(source);
  const relative = path.relative(REPO_ROOT, SWIFT_PATH);

  if (check) {
    const current = existsSync(SWIFT_PATH)
      ? normalizeEol(readFileSync(SWIFT_PATH, 'utf8'))
      : null;
    if (current !== expected) {
      console.error(`${relative} is stale. Run: node scripts/gen-bridge-shim.mjs`);
      process.exitCode = 1;
      return;
    }
    console.log(`${relative} is up to date`);
    return;
  }

  const current = existsSync(SWIFT_PATH) ? readFileSync(SWIFT_PATH, 'utf8') : null;
  if (current === expected) {
    console.log(`${relative} is unchanged`);
    return;
  }
  mkdirSync(path.dirname(SWIFT_PATH), { recursive: true });
  writeFileSync(SWIFT_PATH, expected);
  console.log(
    `wrote ${relative} (${Buffer.byteLength(expected)} bytes) from ` +
    `${path.relative(REPO_ROOT, SHIM_PATH)} (${Buffer.byteLength(source)} bytes)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
