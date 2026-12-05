import { describe, expect, it } from 'vitest';

import { boolToStored, parseBoolSetting, parseNumberSetting, SETTING_KEYS } from '@next/features/settings/model';

describe('settings model', () => {
  it('parses the stored boolean forms the host may return', () => {
    for (const value of [true, 1, '1', 'true', 'yes', 'on']) expect(parseBoolSetting(value)).toBe(true);
    for (const value of [false, 0, '0', 'false', 'no', 'off', null, undefined, '']) {
      expect(parseBoolSetting(value)).toBe(false);
    }
  });

  it('parses numbers with a fallback and clamps nothing itself', () => {
    expect(parseNumberSetting('0.8', 1)).toBe(0.8);
    expect(parseNumberSetting('', 1)).toBe(1);
    expect(parseNumberSetting(null, 1)).toBe(1);
    expect(parseNumberSetting('garbage', 1)).toBe(1);
    expect(parseNumberSetting(-12, 0)).toBe(-12);
  });

  it('serialises booleans the way the host stores them', () => {
    expect(boolToStored(true)).toBe('1');
    expect(boolToStored(false)).toBe('0');
  });

  it('pins the wire keys', () => {
    expect(SETTING_KEYS).toMatchObject({
      volume: 'volume',
      dynamicVolume: 'dynamic_volume',
      dynamicVolumeTarget: 'dynamic_volume_target',
    });
  });
});
