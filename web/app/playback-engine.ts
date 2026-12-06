// The shipping playback engine: the typed backbone engine, with the native
// session bridge wired in.
//
// This replaces the 700-line UI-side `features/playback/engine.ts`. The UI now
// drives `domain/playback/engine.ts` directly (same class the backbone's
// PlaybackController uses); the only UI-specific concern left is resolving the
// process-lifetime `window.freeplayer.playStart/playEnd` calls.
import { BridgeClient } from '@/bridge';
import { audioEngine } from '@/features/playback/audio';
import { PlaybackEngine } from '@/domain/playback/engine';
import type { PlaySessionSnapshot, SessionBridge } from '@/domain/playback/engine';

const bridgeClient = new BridgeClient({ timeoutMs: 60_000 });

/** Session accounting methods; no-ops when the shell bridge is absent. */
const sessionBridge: SessionBridge = {
  async playStart(trackId: number): Promise<number | boolean | null> {
    if (!bridgeClient.available) return null;
    const result = await bridgeClient.invoke('playStart', trackId);
    return typeof result === 'number' || typeof result === 'boolean' ? result : null;
  },
  async playEnd(snapshot: PlaySessionSnapshot): Promise<unknown> {
    if (!bridgeClient.available) return null;
    return bridgeClient.invoke('playEnd', snapshot as never);
  },
};

let engine: PlaybackEngine | null = null;

/** Process-lifetime engine: the media element and graph must survive remounts. */
export function getPlaybackEngine(): PlaybackEngine {
  engine ??= new PlaybackEngine({ bridge: sessionBridge, graph: audioEngine.graphRef });
  return engine;
}

/** Test seam: lets the hook harness inject an engine with a fake graph/element. */
export function __setPlaybackEngineForTests(next: PlaybackEngine | null): void {
  engine = next;
}
