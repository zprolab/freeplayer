#!/usr/bin/env node
// Architecture gate (target architecture §1): dependency direction is checked
// by script, not by convention, and the remaining compatibility-seam budget is
// ratcheted so a slice can only reduce it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const BUDGET = JSON.parse(readFileSync(join(ROOT, 'scripts/architecture-budget.json'), 'utf8'));
const LOWER_LAYERS = ['web/domain', 'web/bridge', 'web/contract'];
const FORBIDDEN_UPWARD = ['@web/app', '@/app', '@web/shell', '@/shell', '@web/features', '@/features', '@web/ui', '@/ui'];
const SEAM = /from\s+['"]@\/core\/client['"]/;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const problems = [];
let seamImports = 0;
for (const layer of LOWER_LAYERS) {
  for (const file of walk(join(ROOT, layer))) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    for (const upward of FORBIDDEN_UPWARD) {
      const re = new RegExp(`from\\s+['"]${upward.replace(/[/@]/g, '\\$&')}(/|['"])`);
      if (re.test(source)) problems.push(`${rel}: imports upward module ${upward}`);
    }
  }
}

// The seam is counted once across the whole web tree (features/shell hold the
// call sites; the seam file itself does not import itself).
// Only bridge/client.ts may read `window.freeplayer`; every other module goes
// through the typed client/platform ports.
for (const file of walk(join(ROOT, 'web'))) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const source = readFileSync(file, 'utf8');
  if (SEAM.test(source)) seamImports += 1;
  if (rel === 'web/bridge/client.ts') continue;
  const directBridge = source.split('\n').some((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return false;
    return /(?:window|globalThis)\.freeplayer\b/.test(line);
  });
  if (directBridge) problems.push(`${rel}: reads window.freeplayer directly (use bridge/client or a platform port)`);
}

const renderTests = walk(join(ROOT, 'web/features')).filter((file) => file.endsWith('.test.tsx')).length;
if (seamImports > BUDGET.coreClientImports) {
  problems.push(`core/client compatibility seam: ${seamImports} imports (budget ${BUDGET.coreClientImports}); the seam must not come back`);
}
if (renderTests < BUDGET.screenRenderTests) {
  problems.push(`screen render tests: ${renderTests} (budget ${BUDGET.screenRenderTests})`);
}

if (problems.length > 0) {
  console.error('architecture check failed:');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`architecture: direction clean, seam ${seamImports}/${BUDGET.coreClientImports}, screen render tests ${renderTests}/${BUDGET.screenRenderTests}`);
