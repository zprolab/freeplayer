// Architecture gate: the portable core may only touch the operating system
// through core/src/platform/**. Everything else — data layer, metadata,
// loudness, import, media, network policy, bridge registry, C ABI — must be
// platform-neutral C++ so the same sources compile for macOS, iOS, Windows and
// the headless dev host.
//
// This test is deliberately a source scan: it catches the cheap regressions
// (a stray <unistd.h>, a #if _WIN32 fallback) that would otherwise only fail
// on the next platform's CI.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const repo = join(__dirname, '..');
const core = join(repo, 'core');

function walk(dir, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) walk(path, out);
    else if (/\.(c|cc|cpp|h|hpp)$/.test(name)) out.push(path);
  }
  return out;
}

const isPlatformLayer = (file) => relative(core, file).startsWith(join('src', 'platform'));
// The dev host is a *host*, not the library: it is allowed to use POSIX sockets
// (the future Win32 host uses Winsock behind the same contract).
const isHostTool = (file) => relative(core, file).startsWith(join('tools', 'devhost'));
const neutral = [
  ...walk(join(core, 'include')),
  ...walk(join(core, 'src')),
].filter((file) => !isPlatformLayer(file) && !isHostTool(file));

const FORBIDDEN_INCLUDES = [
  /#\s*include\s*[<"](windows|winsock2|ws2tcpip|unistd|pthread|dlfcn|dirent|fcntl|libproc|mach\/|mach-o\/|CoreFoundation\/|Foundation\/|AppKit\/|WebKit\/|Security\/|android\/)/,
  /#\s*include\s*[<"]sys\//,
  /#\s*include\s*[<"](arpa\/|netdb\.h|netinet\/)/,
];

const FORBIDDEN_MACROS = /#\s*(if|ifdef|ifndef|elif)\s+.*\b(_WIN32|_WIN64|__APPLE__|__linux__|_MSC_VER)\b/;

describe('portable core neutrality', () => {
  it('has a neutral source set to check', () => {
    expect(neutral.length).toBeGreaterThan(40);
  });

  it('no OS headers outside core/src/platform', () => {
    const offenders: string[] = [];
    for (const file of neutral) {
      const text = readFileSync(file, 'utf8');
      for (const pattern of FORBIDDEN_INCLUDES) {
        if (pattern.test(text)) offenders.push(`${relative(repo, file)}: ${text.match(pattern)![0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no platform conditionals outside core/src/platform', () => {
    const offenders: string[] = [];
    for (const file of neutral) {
      const match = readFileSync(file, 'utf8').match(FORBIDDEN_MACROS);
      if (match) offenders.push(`${relative(repo, file)}: ${match[0].trim()}`);
    }
    // gmtime_s/localtime_s and friends belong behind platform::timestamps;
    // a #if _WIN32 here means OS behaviour leaked into the shared layer.
    expect(offenders).toEqual([]);
  });

  it('keeps both platform implementations behind the same header', () => {
    const header = readFileSync(join(core, 'include', 'fp', 'platform.hpp'), 'utf8');
    expect(header).toContain('resolveHost');
    expect(header).toContain('canonicalize');
    expect(header).toContain('separator');
    expect(header).toContain('logTimestamp');
    // Both hosts must exist so a missing implementation is a link error, not a
    // silent runtime surprise on the platform nobody builds daily.
    for (const name of ['posix.cpp', 'win32.cpp']) {
      expect(statSync(join(core, 'src', 'platform', name)).size).toBeGreaterThan(0);
    }
  });

  it('public headers expose no C++ platform types', () => {
    for (const file of walk(join(core, 'include'))) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toMatch(/std::filesystem/);
    }
  });
});
