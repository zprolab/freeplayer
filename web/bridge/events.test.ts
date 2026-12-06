import { describe, expect, it, vi } from 'vitest';
import { subscribeEvents } from '@web/bridge/events';
import type { BridgeGlobal } from '@/bridge';
import type { EqState } from '@web/contract/models';

function fakeApi() {
  const slots: Record<string, ((payload: unknown) => void) | null> = {
    onMediaKey: null,
    onPlaybackControl: null,
    onEqChange: null,
  };
  const api: BridgeGlobal = {
    _invoke: async () => null,
    onMediaKey: vi.fn((cb: ((action: string) => void) | null | undefined) => {
      slots.onMediaKey = typeof cb === 'function' ? cb as (payload: unknown) => void : null;
    }) as BridgeGlobal['onMediaKey'],
    onPlaybackControl: vi.fn((cb: ((event: { action?: string }) => void) | null | undefined) => {
      slots.onPlaybackControl = typeof cb === 'function' ? cb as (payload: unknown) => void : null;
    }) as BridgeGlobal['onPlaybackControl'],
    onEqChange: vi.fn((cb: ((state: EqState | null) => void) | null | undefined) => {
      slots.onEqChange = typeof cb === 'function' ? cb as (payload: unknown) => void : null;
    }) as BridgeGlobal['onEqChange'],
  };
  return { api, slots };
}

describe('bridge event hub (single-slot channel -> multicast)', () => {
  it('registers each native slot once and fans out to every subscriber', () => {
    const { api, slots } = fakeApi();
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = subscribeEvents(api, { onMediaKey: first });
    const offSecond = subscribeEvents(api, { onMediaKey: second });

    expect(api.onMediaKey).toHaveBeenCalledTimes(1);
    slots.onMediaKey?.('playpause');
    expect(first).toHaveBeenCalledWith('playpause');
    expect(second).toHaveBeenCalledWith('playpause');

    offFirst();
    slots.onMediaKey?.('next');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    offSecond();
    // Last unsubscribe replaces the handler with a no-op exactly once.
    expect(api.onMediaKey).toHaveBeenCalledTimes(2);
  });

  it('shares the hub across channels without overwriting another channel', () => {
    const { api, slots } = fakeApi();
    const media = vi.fn();
    const eq = vi.fn();
    subscribeEvents(api, { onMediaKey: media });
    subscribeEvents(api, { onEqChange: eq });
    expect(api.onMediaKey).toHaveBeenCalledTimes(1);
    expect(api.onEqChange).toHaveBeenCalledTimes(1);
    const state: EqState = { enabled: true, gains: [0], preset: 'Flat' };
    slots.onEqChange?.(state);
    expect(eq).toHaveBeenCalledWith(state);
    expect(media).not.toHaveBeenCalled();
  });
});
