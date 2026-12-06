// Settings port: the cached key/value surface feature hooks use. The backbone
// SettingsStore is the single writer of typed settings; this port adds the
// legacy plugin-scoped keys (`plugin.*`) that are not in the known key table and
// keeps the historical raw-value write semantics.
import { SettingsStore } from '@/domain/settings/store';
import { SETTING_KEYS, type SettingKey } from '@/domain/settings/model';
import { platformClient } from './client';

export type SettingValue = string | number | boolean | null;

const KNOWN_SETTING_KEYS = new Set<string>(Object.values(SETTING_KEYS));
let settingsStore: SettingsStore | null = null;
const loadedKeys = new Set<string>();

function store(): SettingsStore {
  settingsStore ??= new SettingsStore(platformClient);
  return settingsStore;
}

function isKnownSetting(key: string): key is SettingKey {
  return KNOWN_SETTING_KEYS.has(key);
}

/** Test-only: drop the cache so each case starts from its own bridge stubs. */
export function resetSettingsCacheForTests(): void {
  settingsStore = null;
  loadedKeys.clear();
}

export const settings = {
  /** The shared store, for the app composition root (Backbone injection). */
  store,
  async get(key: string): Promise<SettingValue> {
    if (!isKnownSetting(key)) return platformClient.invokeRaw('getSetting', key) as Promise<SettingValue>;
    if (!loadedKeys.has(key)) {
      try {
        const value = await platformClient.invokeRaw('getSetting', key);
        store().applyCached(key, (value ?? null) as SettingValue);
        loadedKeys.add(key);
      } catch {
        // Do not pin a failed read as null: the next call retries.
        return null;
      }
    }
    return (store().get(key) ?? null) as SettingValue;
  },
  /** Read straight from native, bypassing the cache (resync after a failed write). */
  getFresh(key: string): Promise<SettingValue> {
    return platformClient.invokeRaw('getSetting', key) as Promise<SettingValue>;
  },
  async set(key: string, value: unknown): Promise<unknown> {
    if (!isKnownSetting(key)) return platformClient.invokeRaw('setSetting', { key, value });
    const result = await platformClient.invokeRaw('setSetting', { key, value });
    // A `false` answer is a rejected write: keep the old value visible.
    if (result !== false) store().applyCached(key, value as SettingValue);
    return result;
  },
  async getOr(key: string, fallback: unknown): Promise<unknown> {
    const value = await settings.get(key);
    return value === undefined || value === null || value === '' ? fallback : value;
  },
};
