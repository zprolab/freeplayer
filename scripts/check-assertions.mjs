#!/usr/bin/env node
// Type-assertion gate for the web layer.
//
// The 2026-12 review found `as unknown as` more dangerous than `any`: it
// silences a real boundary instead of parsing it. Only the platform/global
// declarations may cast; anything else must be replaced with a guard or a typed
// port. The compatibility seam in core/client.ts is the single temporary
// exception and is removed by the PR-3 type-seam slice.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const ALLOWED = new Set(['web/core/client.ts']);
const PATTERN = /as\s+unknown\s+as/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'build' || name === '.git') continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const offenders = [];
for (const file of walk(join(ROOT, 'web'))) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const source = readFileSync(file, 'utf8');
  const lines = source.split('\n');
  lines.forEach((line, index) => {
    if (PATTERN.test(line) && !ALLOWED.has(rel)) offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
  });
}

if (offenders.length > 0) {
  console.error('as unknown as is only allowed in the platform/global seam:');
  for (const offender of offenders) console.error(`  ${offender}`);
  process.exit(1);
}
console.log('assertion budget: 0 outside the temporary core/client.ts seam');
