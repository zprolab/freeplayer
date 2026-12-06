import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settings, resetSettingsCacheForTests } from '@/platform/settings';

type FreeplayerHost = {
  getSetting: (key: string) => Promise<unknown>;
  setSetting: (payload: { key: string; value: unknown }) => Promise<unknown>;
};

let fp: FreeplayerHost;

beforeEach(() => {
  resetSettingsCacheForTests();
  fp = { getSetting: vi.fn(async () => null), setSetting: vi.fn(async () => true) };
  window.freeplayer = fp as unknown as NonNullable<Window['freeplayer']>;
});

describe('settings cache', () => {
  it('does not pin a failed read as null; a later read retries and succeeds', async () => {
    fp.getSetting = vi.fn()
      .mockRejectedValueOnce(new Error('bridge busy'))
      .mockResolvedValueOnce('0.6');

    expect(await settings.get('volume')).toBeNull();
    expect(await settings.get('volume')).toBe('0.6');
    expect(fp.getSetting).toHaveBeenCalledTimes(2);
  });

  it('caches a successful read for the rest of the process', async () => {
    fp.getSetting = vi.fn(async () => '0.7');
    expect(await settings.get('volume')).toBe('0.7');
    expect(await settings.get('volume')).toBe('0.7');
    expect(fp.getSetting).toHaveBeenCalledTimes(1);
  });

  it('does not cache a rejected write (false answer)', async () => {
    fp.getSetting = vi.fn(async () => '0.2');
    fp.setSetting = vi.fn(async () => false);

    expect(await settings.set('volume', '0.9')).toBe(false);
    expect(await settings.get('volume')).toBe('0.2');
  });
});
