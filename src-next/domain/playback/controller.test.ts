import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BridgeEventHandlers } from '@next/bridge';
import type { PlayerEvent } from '@next/domain/player/machine';
import type { PlayerState } from '@next/domain/player/state';
import type { Store } from '@next/domain/player/store';
import { PlaybackController } from '@next/domain/playback/controller';
import { PlaybackEngine } from '@next/domain/playback/engine';
import { playerReducer } from '@next/domain/player/machine';
import { initialPlayerState } from '@next/domain/player/state';
import { createStore } from '@next/domain/player/store';
import {
  createFakeAudioElement,
  createFakeGraph,
  makeTrack,
  type FakeAudioElementHandle,
  type FakeGraphHarness,
} from '@next/domain/playback/test-doubles';

interface Harness {
  controller: PlaybackController;
  engine: PlaybackEngine;
  audio: FakeAudioElementHandle;
  graph: FakeGraphHarness;
  store: Store<PlayerState, PlayerEvent>;
  pushHandlers: { current: BridgeEventHandlers | null };
  onNext: ReturnType<typeof vi.fn>;
  onPrevious: ReturnType<typeof vi.fn>;
  reported: boolean[];
  disposePush: ReturnType<typeof vi.fn>;
}

function setup(): Harness {
  const audio = createFakeAudioElement();
  const graph = createFakeGraph();
  const engine = new PlaybackEngine({
    createElement: () => audio.element,
    graph: graph.graph,
    mediaSrc: (path) => `test://${encodeURIComponent(path)}`,
    health: { intervalMs: 10_000 },
  });
  const store = createStore(playerReducer, initialPlayerState);
  const pushHandlers: { current: BridgeEventHandlers | null } = { current: null };
  const onNext = vi.fn();
  const onPrevious = vi.fn();
  const reported: boolean[] = [];
  const disposePush = vi.fn();
  const controller = new PlaybackController({
    engine,
    store,
    reportPlaybackState: (isPlaying) => {
      reported.push(isPlaying);
    },
    onNext,
    onPrevious,
    subscribePush: (handlers) => {
      pushHandlers.current = handlers;
      return disposePush;
    },
  });
  return { controller, engine, audio, graph, store, pushHandlers, onNext, onPrevious, reported, disposePush };
}

const track = makeTrack({ id: 1, duration: 200 });

describe('PlaybackController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('plays through the engine and keeps the store in sync', async () => {
    const h = setup();
    await h.controller.play(track);
    expect(h.store.getState()).toMatchObject({ status: 'playing', track: { id: 1 } });
    expect(h.reported).toEqual([true]);

    h.audio.setDuration(200);
    h.audio.advance(10);
    expect(h.store.getState().position).toBe(10);
    h.controller.dispose();
    h.engine.dispose();
  });

  it('keeps the attempted track and reports the error on a failed start', async () => {
    const h = setup();
    h.audio.failNextPlay('decode failed');
    await expect(h.controller.play(track)).rejects.toThrow('decode failed');
    const state = h.store.getState();
    expect(state.status).toBe('error');
    expect(state.track?.id).toBe(1);
    expect(state.error).toMatchObject({ code: 'PLAYBACK_FAILED', trackId: 1 });
    h.controller.dispose();
    h.engine.dispose();
  });

  it('maps engine failures (decode) to MEDIA_MISSING', async () => {
    const h = setup();
    await h.controller.play(track);
    h.audio.triggerError(3, 'decode');
    expect(h.store.getState().error).toMatchObject({ code: 'MEDIA_MISSING', trackId: 1 });
    h.controller.dispose();
    h.engine.dispose();
  });

  it('drives toggle/seek/volume/mute from the UI', async () => {
    const h = setup();
    await h.controller.play(track);
    h.controller.pause();
    expect(h.store.getState().status).toBe('paused');
    h.controller.toggle();
    await vi.waitFor(() => expect(h.store.getState().status).toBe('playing'));

    h.controller.seek(30);
    expect(h.store.getState().position).toBe(30);
    h.controller.setVolume(0.4);
    expect(h.store.getState().volume).toBeCloseTo(0.4);
    h.controller.setMuted(true);
    expect(h.store.getState().muted).toBe(true);
    h.controller.dispose();
    h.engine.dispose();
  });

  it('routes media keys and tray commands', async () => {
    const h = setup();
    await h.controller.play(track);
    expect(h.pushHandlers.current).not.toBeNull();

    h.pushHandlers.current?.onMediaKey?.('playpause');
    expect(h.engine.paused).toBe(true);
    h.pushHandlers.current?.onMediaKey?.('playpause');
    await vi.waitFor(() => expect(h.engine.paused).toBe(false));

    h.pushHandlers.current?.onPlaybackControl?.({ action: 'next' });
    h.pushHandlers.current?.onPlaybackControl?.({ action: 'previous' });
    expect(h.onNext).toHaveBeenCalledTimes(1);
    expect(h.onPrevious).toHaveBeenCalledTimes(1);
    h.controller.dispose();
    h.engine.dispose();
  });

  it('reports pause/ended to the native now-playing UI', async () => {
    const h = setup();
    await h.controller.play(track);
    h.audio.setDuration(200);
    h.audio.advance(200);
    h.engine.pause();
    expect(h.reported).toEqual([true, false]);
    h.controller.dispose();
    h.engine.dispose();
  });

  it('unsubscribes from push on dispose', async () => {
    const h = setup();
    h.controller.dispose();
    expect(h.disposePush).toHaveBeenCalledTimes(1);
    h.engine.dispose();
  });
});
