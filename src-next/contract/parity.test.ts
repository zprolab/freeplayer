// @vitest-environment node
// The contract must not drift from the shim: this is the clean-room equivalent
// of the legacy bridgeShim/bridgeShapes gates. It reads the shim source instead
// of importing it (the shim is a browser IIFE, not a module).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { RPC_METHODS } from '@next/contract/methods';

const shimUrl = new URL('../../core/bridge/fp-shim.js', import.meta.url);
const shimSource = readFileSync(fileURLToPath(shimUrl), 'utf8');

/** Names of the functions declared on the shim's `var api = { ... }` object. */
function shimApiNames(): string[] {
  const start = shimSource.indexOf('var api = {');
  const end = shimSource.indexOf('api._invoke = function');
  expect(start, 'shim api block not found').toBeGreaterThan(-1);
  expect(end, 'shim _invoke marker not found').toBeGreaterThan(start);
  const block = shimSource.slice(start, end);
  return [...block.matchAll(/^\s{4}(\w+): function/gm)].map((match) => match[1] as string);
}

describe('bridge contract', () => {
  const names = shimApiNames();
  const eventRegistrars = names.filter((name) => name.startsWith('on'));
  const rpcNames = names.filter((name) => !name.startsWith('on'));

  it('has exactly the 57 request/response methods the shim exposes', () => {
    expect(RPC_METHODS.length).toBe(57);
    expect([...rpcNames].sort()).toEqual([...RPC_METHODS].sort());
  });

  it('covers the three push-channel registrations separately', () => {
    expect(eventRegistrars.sort()).toEqual(['onEqChange', 'onMediaKey', 'onPlaybackControl']);
  });

  it('keeps RPC_METHODS free of duplicates', () => {
    expect(new Set(RPC_METHODS).size).toBe(RPC_METHODS.length);
  });
});
