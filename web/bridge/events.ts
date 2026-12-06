// Push channels (native -> renderer). These are not RPC calls: the shim writes
// the callback onto a single window slot instead of returning a promise, so the
// slot can only ever hold ONE handler. This module is therefore a multicast hub:
// the hub registers the native slot once and fans every push out to all current
// subscribers; the last unsubscribe detaches (the bridge has no off switch, so
// it installs a no-op).
import type { EqState, MediaAction, PlaybackControlEvent } from '@web/contract/models';
import type { BridgeGlobal } from './global';

export interface BridgeEventHandlers {
  onMediaKey?: (action: MediaAction) => void;
  onPlaybackControl?: (event: PlaybackControlEvent) => void;
  onEqChange?: (state: EqState | null) => void;
}

function parseAction(value: unknown): MediaAction | null {
  return value === 'playpause' || value === 'next' || value === 'previous' ? value : null;
}

class BridgeEventHub {
  private readonly api: BridgeGlobal;
  private readonly mediaKey = new Set<(action: MediaAction) => void>();
  private readonly control = new Set<(event: PlaybackControlEvent) => void>();
  private readonly eq = new Set<(state: EqState | null) => void>();
  private attached = false;

  constructor(api: BridgeGlobal) {
    this.api = api;
  }

  subscribe(handlers: BridgeEventHandlers): () => void {
    const entries: Array<[Set<unknown>, unknown]> = [];
    if (handlers.onMediaKey !== undefined) {
      this.mediaKey.add(handlers.onMediaKey);
      entries.push([this.mediaKey, handlers.onMediaKey]);
    }
    if (handlers.onPlaybackControl !== undefined) {
      this.control.add(handlers.onPlaybackControl);
      entries.push([this.control, handlers.onPlaybackControl]);
    }
    if (handlers.onEqChange !== undefined) {
      this.eq.add(handlers.onEqChange);
      entries.push([this.eq, handlers.onEqChange]);
    }
    this.attach();
    return () => {
      for (const [set, handler] of entries) set.delete(handler);
      if (this.mediaKey.size === 0 && this.control.size === 0 && this.eq.size === 0) this.detach();
    };
  }

  private attach(): void {
    if (this.attached) return;
    this.attached = true;
    if (typeof this.api.onMediaKey === 'function') {
      this.api.onMediaKey((action: string) => {
        const parsed = parseAction(action);
        if (parsed === null) return;
        for (const handler of [...this.mediaKey]) handler(parsed);
      });
    }
    if (typeof this.api.onPlaybackControl === 'function') {
      this.api.onPlaybackControl((event: { action?: string }) => {
        const parsed = parseAction(event?.action);
        if (parsed === null) return;
        for (const handler of [...this.control]) handler({ action: parsed });
      });
    }
    if (typeof this.api.onEqChange === 'function') {
      this.api.onEqChange((state: EqState | null) => {
        for (const handler of [...this.eq]) handler(state);
      });
    }
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached = false;
    if (typeof this.api.onMediaKey === 'function') this.api.onMediaKey(() => {});
    if (typeof this.api.onPlaybackControl === 'function') this.api.onPlaybackControl(() => {});
    if (typeof this.api.onEqChange === 'function') this.api.onEqChange(() => {});
  }
}

const hubs = new WeakMap<BridgeGlobal, BridgeEventHub>();

/** Subscribe to the channels present in `handlers`; returns the detach fn. */
export function subscribeEvents(api: BridgeGlobal | undefined, handlers: BridgeEventHandlers): () => void {
  if (api === undefined) return () => {};
  let hub = hubs.get(api);
  if (hub === undefined) {
    hub = new BridgeEventHub(api);
    hubs.set(api, hub);
  }
  return hub.subscribe(handlers);
}
