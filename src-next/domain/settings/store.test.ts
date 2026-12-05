import { describe, expect, it } from 'vitest';

import { BridgeClient } from '@next/bridge';
import { FakeBridge } from '@next/bridge';
import { SETTING_KEYS } from '@next/domain/settings/model';
import { SettingsStore } from '@next/domain/settings/store';

function setup(seed: Record<string, string> = {}) {
  const fake = new FakeBridge({ settings: seed });
  const client = new BridgeClient({ api: fake.api });
  const store = new SettingsStore(client);
  return { fake, store };
}

describe('SettingsStore', () => {
  it('loads values and applies defaults for unset keys', async () => {
    const { store } = setup({ volume: '0.4', dynamic_volume: '1' });
    await store.load();
    expect(store.getNumber(SETTING_KEYS.volume, 1)).toBeCloseTo(0.4);
    expect(store.getBool(SETTING_KEYS.dynamicVolume)).toBe(true);
    expect(store.getString(SETTING_KEYS.importMode)).toBe('copy');
    expect(store.getNumber(SETTING_KEYS.dynamicVolumeTarget, 0)).toBe(-18);
  });

  it('persists writes as strings and notifies subscribers', async () => {
    const { fake, store } = setup();
    await store.load();
    let notified = 0;
    store.subscribe(() => (notified += 1));
    await store.set(SETTING_KEYS.volume, 0.25);
    expect(fake.settings.get('volume')).toBe('0.25');
    expect(store.getNumber(SETTING_KEYS.volume, 1)).toBeCloseTo(0.25);
    expect(notified).toBe(1);

    await store.setBool(SETTING_KEYS.dynamicVolume, true);
    expect(fake.settings.get('dynamic_volume')).toBe('1');
    expect(notified).toBe(2);
  });

  it('keeps the previous value when the write fails', async () => {
    const fake = new FakeBridge({ settings: { volume: '0.5' } });
    const client = new BridgeClient({ api: fake.api });
    const store = new SettingsStore(client);
    await store.load();
    const original = fake.api.setSetting;
    fake.api.setSetting = () => Promise.reject(new Error('disk full'));
    await expect(store.set(SETTING_KEYS.volume, 0.9)).rejects.toThrow('disk full');
    expect(store.getNumber(SETTING_KEYS.volume, 1)).toBeCloseTo(0.5);
    fake.api.setSetting = original;
  });
});
