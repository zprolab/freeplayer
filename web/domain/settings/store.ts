// Typed settings store. Loads the keys the app uses once at start, then serves
// synchronous reads (so the UI/backbone do not re-query native per render) and
// persists writes through the bridge. A failed write keeps the previous value:
// the UI must not show a toggle that native rejected.

import type { BridgeClient } from '@web/bridge';
import {
  boolToStored,
  encodeSetting,
  parseBoolSetting,
  parseNumberSetting,
  SETTING_DEFAULTS,
  SETTING_KEYS,
  type SettingKey,
} from './model';

export type SettingValue = string | number | boolean | null;

const ALL_KEYS = Object.values(SETTING_KEYS);

export class SettingsStore {
  private readonly client: BridgeClient;
  private readonly values = new Map<SettingKey, SettingValue>();
  private readonly listeners = new Set<() => void>();

  constructor(client: BridgeClient) {
    this.client = client;
  }

  async load(keys: readonly SettingKey[] = ALL_KEYS): Promise<void> {
    const entries = await Promise.all(
      keys.map(async (key) => {
        try {
          return [key, await this.client.invoke('getSetting', key)] as const;
        } catch {
          // A missing/failed read behaves like "not set" (defaults apply).
          return [key, null] as const;
        }
      }),
    );
    this.values.clear();
    for (const [key, value] of entries) {
      this.values.set(key, value === undefined ? null : (value as SettingValue));
    }
    this.emit();
  }

  get(key: SettingKey): SettingValue | undefined {
    const value = this.values.get(key);
    if (value === undefined || value === null || value === '') {
      return SETTING_DEFAULTS[key];
    }
    return value;
  }

  getBool(key: SettingKey): boolean {
    return parseBoolSetting(this.get(key));
  }

  getNumber(key: SettingKey, fallback: number): number {
    return parseNumberSetting(this.get(key), fallback);
  }

  getString(key: SettingKey): string {
    const value = this.get(key);
    if (typeof value === 'string') return value;
    return SETTING_DEFAULTS[key] ?? '';
  }

  /** Persist one value; resolves only after native accepted it. */
  async set(key: SettingKey, value: string | number | boolean): Promise<void> {
    await this.client.invoke('setSetting', { key, value: encodeSetting(value) });
    this.values.set(key, value);
    this.emit();
  }

  /**
   * Cache a value that was persisted through another path. The compatibility
   * layer (core/client) keeps its historical raw-value bridge write, then calls
   * this so later synchronous reads see the new value.
   */
  applyCached(key: SettingKey, value: SettingValue): void {
    this.values.set(key, value);
    this.emit();
  }

  async setBool(key: SettingKey, value: boolean): Promise<void> {
    await this.client.invoke('setSetting', { key, value: boolToStored(value) });
    this.values.set(key, value);
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
