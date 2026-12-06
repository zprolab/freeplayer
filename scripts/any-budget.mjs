#!/usr/bin/env node
// `any` budget for the TypeScript web app.
//
// The migration left hundreds of explicit `any`s in the legacy-shaped UI code
// (callbacks and bridge payloads that were ported as-is). They are debt, not a
// licence: this gate freezes the current count so it can only shrink. Every
// new `any` fails CI, and lowering the number below LIMIT should be paired
// with lowering LIMIT in the same commit.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const LIMIT = 517;
const ROOT = new URL('../web', import.meta.url).pathname;

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith('.ts') || entry.name.endsWith('.tsx') ? [path] : [];
  });
}

const perFile = [];
let total = 0;
for (const file of walk(ROOT)) {
  // Explicit-any positions only (`: any`, `<any>`, `as any`, `any[]`); prose in
  // comments is not a type escape and must not consume the budget.
  const matches = readFileSync(file, 'utf8').match(/(?::\s*any\b|<any\b|as\s+any\b|any\[\])/g);
  if (matches === null) continue;
  total += matches.length;
  perFile.push([relative(ROOT, file), matches.length]);
}

if (total > LIMIT) {
  perFile.sort((a, b) => b[1] - a[1]);
  console.error(`any budget exceeded: ${total} > ${LIMIT}`);
  console.error('Top files:');
  for (const [file, count] of perFile.slice(0, 10)) console.error(`  ${count}\t${file}`);
  console.error('\nReplace `any` with a real type, or (for a deliberate boundary) `unknown` plus a guard.');
  process.exit(1);
}

console.log(`any budget: ${total}/${LIMIT}${total < LIMIT ? ' (lower LIMIT to lock in the improvement)' : ''}`);
