// Push channels (native -> renderer). These are not RPC calls: the shim writes
// the callback onto a window slot instead of returning a promise. Detaching is
// "register a no-op", because the bridge has no off switch.

import type { EqState, MediaAction, PlaybackControlEvent } from '@next/contract/models';
import type { BridgeGlobal } from './global';

export interface BridgeEventHandlers {
  onMediaKey?: (action: MediaAction) => void;
  onPlaybackControl?: (event: PlaybackControlEvent) => void;
  onEqChange?: (state: EqState | null) => void;
}

function parseAction(value: unknown): MediaAction | null {
  return value === 'playpause' || value === 'next' || value === 'previous' ? value : null;
}

/** Subscribe to the channels present in `handlers`; returns the detach fn. */
export function subscribeEvents(api: BridgeGlobal | undefined, handlers: BridgeEventHandlers): () => void {
  if (api === undefined) return () => {};

  if (handlers.onMediaKey !== undefined && typeof api.onMediaKey === 'function') {
    const onMediaKey = handlers.onMediaKey;
    api.onMediaKey((action: string) => {
      const parsed = parseAction(action);
      if (parsed !== null) onMediaKey(parsed);
    });
  }
  if (handlers.onPlaybackControl !== undefined && typeof api.onPlaybackControl === 'function') {
    const onPlaybackControl = handlers.onPlaybackControl;
    api.onPlaybackControl((event: { action?: string }) => {
      const parsed = parseAction(event?.action);
      if (parsed !== null) onPlaybackControl({ action: parsed });
    });
  }
  if (handlers.onEqChange !== undefined && typeof api.onEqChange === 'function') {
    const onEqChange = handlers.onEqChange;
    api.onEqChange((state: EqState | null) => onEqChange(state));
  }

  return () => {
    if (typeof api.onMediaKey === 'function') api.onMediaKey(() => {});
    if (typeof api.onPlaybackControl === 'function') api.onPlaybackControl(() => {});
    if (typeof api.onEqChange === 'function') api.onEqChange(() => {});
  };
}
