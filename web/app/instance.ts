// The process-lifetime Backbone instance used by the shipping UI.
//
// The facade owns the typed player store and the PlaybackController; the engine
// and queue are injected so the UI keeps one audio graph and one queue. Push
// channels and auto-advance stay UI-owned while the legacy reducer is still
// being retired, hence the two flags.
import { BridgeClient } from '@/bridge';
import { Backbone } from '@/app/backbone';
import { getPlaybackEngine } from '@/app/playback-engine';
import { getQueueStore } from '@/app/queue';
import { settings as platformSettings } from '@/platform/settings';

let backbone: Backbone | null = null;

export function getBackbone(): Backbone {
  backbone ??= new Backbone({
    client: new BridgeClient({ timeoutMs: 600_000 }),
    engine: getPlaybackEngine(),
    queue: getQueueStore(),
    settings: platformSettings.store(),
    ownPushSubscription: true,
    autoAdvance: false,
    pushChannels: 'transport',
  });
  return backbone;
}

/** Test seam: the hook harness injects a backbone built on a fake engine. */
export function __setBackboneForTests(next: Backbone | null): void {
  backbone = next;
}
