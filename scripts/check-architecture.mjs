#!/usr/bin/env node
// Architecture gate (target architecture §1): dependency direction is checked
// by script, not by convention, and the remaining compatibility-seam budget is
// ratcheted so a slice can only reduce it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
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

// Test-only modules: every module a test imports must also be reachable from
// production code (the review found three modules that only tests imported).
const webRoot = join(ROOT, 'web');
const productionImports = new Set();
const testFiles = [];
const resolveSpecifier = (from, spec) => {
  const aliases = [['@web/', webRoot], ['@/', webRoot], ['@root/', ROOT]];
  let base = null;
  for (const [prefix, dir] of aliases) {
    if (spec.startsWith(prefix)) base = join(dir, spec.slice(prefix.length));
  }
  if (base === null && (spec.startsWith('./') || spec.startsWith('../'))) base = resolve(dirname(from), spec);
  if (base === null) return null;
  return base.replace(/\.(ts|tsx|js|jsx)$/, '');
};
for (const file of walk(webRoot)) {
  const isTest = /\.test\.(ts|tsx)$/.test(file);
  const source = readFileSync(file, 'utf8');
  if (isTest) testFiles.push(file);
  for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
    const target = resolveSpecifier(file, match[1]);
    if (target !== null && !isTest) productionImports.add(target);
  }
}
const testOnly = [];
for (const file of testFiles) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/from\s+'([^']+)'/g)) {
    const target = resolveSpecifier(file, match[1]);
    if (target === null || !target.startsWith(webRoot)) continue;
    if (target.includes('test-doubles') || target.includes('/test/setup') || target.endsWith('.d')) continue;
    if (!productionImports.has(target)) {
      testOnly.push(`${rel}: imports test-only module ${relative(ROOT, target)}`);
    }
  }
}
problems.push(...testOnly);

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
