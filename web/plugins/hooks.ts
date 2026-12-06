export const EVENT_CHANNELS = ['trackChanged', 'playbackChanged'] as const;
export type EventChannel = (typeof EVENT_CHANNELS)[number];
export type EventPayload = unknown;
export type EventCallback = (payload: EventPayload) => void;

/** A hook exported by a plugin module after `activate`. The argument shapes are
 *  plugin-facing payloads (projected track rows / playback state), so the host
 *  only promises that it passes an object through; a plugin's own typing is
 *  erased at the worker boundary. */
export type PluginHook = (payload: unknown) => unknown;

/** The hooks object a plugin returns from `activate`. It is attacker-controlled
 *  data, so entries stay `unknown` until validated as callable. */
export type PluginHooks = Record<string, unknown>;

/** Narrow one hooks entry to something callable, or null when the plugin did
 *  not export a callable for that hook. */
export function asPluginHook(value: unknown): PluginHook | null {
  return typeof value === 'function' ? (value as PluginHook) : null;
}

// Owner-aware event bus. Listeners may be registered with an owner id so
// that a whole plugin's listeners can be dropped in one call
// (removeOwner) when it is disabled/uninstalled — preventing zombie
// listeners from reactivated plugins firing twice.
export interface EventBus {
  on(channel: string, cb: EventCallback, ownerId?: string): void;
  off(channel: string, cb: EventCallback): void;
  removeOwner(ownerId: string): void;
  emit(channel: string, payload: EventPayload): void;
  listeners(channel: string): EventCallback[];
}

export function createEventBus(): EventBus {
  const listeners = new Map<string, Set<{ cb: EventCallback; owner?: string }>>(); // channel -> Set<{ cb, owner }>
  return {
    on(channel: string, cb: EventCallback, ownerId?: string): void {
      if (!(EVENT_CHANNELS as readonly string[]).includes(channel)) throw new Error(`unknown event channel: ${channel}`);
      if (typeof cb !== 'function') return;
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add({ cb, owner: ownerId });
    },
    off(channel: string, cb: EventCallback): void {
      const set = listeners.get(channel);
      if (!set) return;
      for (const entry of set) if (entry.cb === cb) set.delete(entry);
    },
    removeOwner(ownerId: string): void {
      for (const set of listeners.values()) {
        for (const entry of set) if (entry.owner === ownerId) set.delete(entry);
      }
    },
    emit(channel: string, payload: EventPayload): void {
      if (!(EVENT_CHANNELS as readonly string[]).includes(channel)) throw new Error(`unknown event channel: ${channel}`);
      for (const entry of listeners.get(channel) || []) {
        try { entry.cb(payload); } catch { /* plugin listener error is isolated */ }
      }
    },
    listeners(channel: string): EventCallback[] {
      return [...(listeners.get(channel) || [])].map((entry) => entry.cb);
    },
  };
}

// Host-side hook timeout. The timer is always cleared once the race settles
// (fast hook or timeout). NOTE: this is host-side containment only — the
// plugin's promise keeps running in the worker after a timeout; the worker
// sandbox makes that safe (it cannot touch the host), and the pending
// result, if any, is simply dropped when the seq is no longer awaited.
export function hookTimeout<T>(fn: () => T | Promise<T>, ms = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('hook timeout')), ms);
  });
  return Promise.race<T>([Promise.resolve().then(fn), timeout])
    .finally(() => clearTimeout(timer));
}
