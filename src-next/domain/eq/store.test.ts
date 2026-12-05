import { describe, expect, it } from 'vitest';

import { BridgeClient, FakeBridge } from '@next/bridge';
import { EqStore } from '@next/domain/eq/store';

function setup() {
  const fake = new FakeBridge({ eq: { enabled: true, gains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], preset: 'Rock' } });
  return { fake, store: new EqStore(new BridgeClient({ api: fake.api })) };
}

describe('EqStore', () => {
  it('loads native EQ state', async () => {
    const { store } = setup();
    const state = await store.load();
    expect(state.enabled).toBe(true);
    expect(state.gains).toHaveLength(10);
    expect(state.preset).toBe('Rock');
  });

  it('validates, clamps and persists gains', async () => {
    const { fake, store } = setup();
    await store.load();
    await store.set([100, -100, 0, 0, 0, 0, 0, 0, 0, 0], false, 'Custom');
    const saved = fake.eq;
    expect(saved?.enabled).toBe(false);
    expect(saved?.gains[0]).toBe(12);
    expect(saved?.gains[1]).toBe(-12);
    expect(store.snapshot.preset).toBe('Custom');
    await expect(store.set([1, 2], true)).rejects.toThrow(/needs 10 gains/);
    await expect(store.set(Array.from({ length: 10 }, () => Number.NaN), true)).rejects.toThrow(/finite/);
  });

  it('applies push updates without writing back to native', async () => {
    const { fake, store } = setup();
    await store.load();
    let saved = 0;
    const original = fake.api.setEq;
    fake.api.setEq = async () => {
      saved += 1;
      return true;
    };
    store.applyPush({ enabled: false, gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'Flat' });
    expect(store.snapshot.preset).toBe('Flat');
    expect(saved).toBe(0);
    fake.api.setEq = original;
  });
});
