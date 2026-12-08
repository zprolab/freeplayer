#!/usr/bin/env node
// Error-visibility gate: a catch block in the user-facing layers must either
// report through the ErrorBus or say why it is intentionally silent
// (`// no-report: <reason>`). Low-level cleanup modules (domain/playback,
// bridge, platform) are out of scope: they return failures to their caller.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LAYERS = ['web/features', 'web/shell'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') && !/\.test\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const offenders = [];
for (const layer of LAYERS) {
  for (const file of walk(join(ROOT, layer))) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/catch\s*(?:\([^)]*\))?\s*\{/g)) {
      let index = match.index + match[0].length;
      let depth = 1;
      while (index < source.length && depth > 0) {
        if (source[index] === '{') depth += 1;
        if (source[index] === '}') depth -= 1;
        index += 1;
      }
      const body = source.slice(match.index + match[0].length, index);
      if (/reportError\s*\(/.test(body)) continue;
      if (/\/\/\s*no-report\s*:/.test(body)) continue;
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${rel}:${line} catch block neither reports nor is marked // no-report:`);
    }
  }
}

if (offenders.length > 0) {
  console.error('error reporting gate failed:');
  for (const offender of offenders) console.error(`  ${offender}`);
  process.exit(1);
}
console.log('error reporting: every user-facing catch reports or is marked');
