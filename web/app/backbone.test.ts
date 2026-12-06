import { afterEach, describe, expect, it, vi } from 'vitest';

import { BridgeClient, FakeBridge } from '@web/bridge';
import { Backbone } from '@web/app/backbone';
import { SETTING_KEYS } from '@web/domain/settings/model';
import { PlaybackEngine } from '@web/domain/playback/engine';
import {
  createFakeAudioElement,
  createFakeGraph,
  makeTrack,
  type FakeAudioElementHandle,
  type FakeGraphHarness,
} from '@web/domain/playback/test-doubles';

function setup(options: { healthIntervalMs?: number } = {}) {
  const fake = new FakeBridge({
    tracks: [makeTrack({ id: 1, duration: 120 }), makeTrack({ id: 2, title: 'Two', file_path: '/music/two.flac' })],
    playlists: [{ id: 1, name: 'Mix', description: null, created_at: '', updated_at: '' }],
    settings: { volume: '0.4', dynamic_volume: '1', dynamic_volume_target: '-20', play_mode: 'sequential' },
    eq: { enabled: true, gains: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'Custom' },
    scanFiles: ['/src/a.wav'],
  });
  const audio: FakeAudioElementHandle = createFakeAudioElement();
  const graph: FakeGraphHarness = createFakeGraph();
  const engine = new PlaybackEngine({
    createElement: () => audio.element,
    graph: graph.graph,
    mediaSrc: (path) => `test://${encodeURIComponent(path)}`,
    now: () => 1_000_000,
    health: { intervalMs: options.healthIntervalMs ?? 60_000 },
  });
  const backbone = new Backbone({ client: new BridgeClient({ api: fake.api }), engine });
  return { fake, audio, graph, engine, backbone };
}

function disposeAll(context: ReturnType<typeof setup>): void {
  context.backbone.dispose();
  context.engine.dispose();
}

describe('Backbone', () => {
  afterEach(() => {
    // tests dispose explicitly; nothing global to reset
  });

  it('starts the stores and applies persisted player settings', async () => {
    const context = setup();
    const snapshot = await context.backbone.start();
    expect(snapshot.tracks.map((track) => track.id)).toEqual([1, 2]);
    expect(snapshot.playlists.map((playlist) => playlist.name)).toEqual(['Mix']);
    expect(context.engine.currentVolume).toBeCloseTo(0.4);
    expect(context.backbone.player.getState().volume).toBeCloseTo(0.4);
    expect(context.backbone.getDynamicVolume()).toEqual({ enabled: true, targetDb: -20 });
    expect(context.backbone.eq.snapshot.preset).toBe('Custom');
    // EQ loaded at start is applied to the running graph (pending until connect).
    context.audio.dispatch('play');
    expect(context.graph.context().filters[0]?.gain.value).toBe(1);
    disposeAll(context);
  });

  it('plays a track and advances the queue sequentially', async () => {
    const context = setup();
    await context.backbone.start();
    const first = context.backbone.library.all[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    context.backbone.playTrack(first);
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('playing'));
    expect(context.backbone.queue.current?.id).toBe(1);

    context.backbone.next();
    await vi.waitFor(() => expect(context.backbone.queue.current?.id).toBe(2));
    expect(context.backbone.player.getState().track?.id).toBe(2);
    expect(context.audio.element.src).toContain('two.flac');
    disposeAll(context);
  });

  it('dispose detaches transport subscribers and is idempotent', async () => {
    const context = setup();
    await context.backbone.start();
    let notified = 0;
    context.backbone.transport.subscribe(() => { notified += 1; });
    expect(context.backbone.transport.listenerCount).toBe(1);
    context.backbone.dispose();
    expect(context.backbone.transport.listenerCount).toBe(0);
    context.backbone.queue.setMode('shuffle');
    expect(notified).toBe(0);
    expect(() => context.backbone.dispose()).not.toThrow();
    disposeAll(context);
  });

  it('restarts the current track in repeat-one mode', async () => {
    const context = setup();
    await context.backbone.start();
    const first = context.backbone.library.all[0];
    if (first === undefined) return;
    await context.backbone.setPlayMode('repeat-one');
    // Persisted through the same command, so a restart restores it.
    expect(context.backbone.settings.getString(SETTING_KEYS.playMode)).toBe('repeat-one');
    context.backbone.playTrack(first);
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('playing'));
    context.audio.element.currentTime = 10;
    context.backbone.next();
    await vi.waitFor(() => expect(context.audio.element.currentTime).toBe(0));
    expect(context.backbone.queue.current?.id).toBe(1);
    disposeAll(context);
  });

  it('routes native media keys through the controller', async () => {
    const context = setup();
    await context.backbone.start();
    const first = context.backbone.library.all[0];
    if (first === undefined) return;
    context.backbone.playTrack(first);
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('playing'));

    context.fake.emitMediaKey('playpause');
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('paused'));
    context.fake.emitMediaKey('playpause');
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('playing'));

    context.fake.emitMediaKey('next');
    await vi.waitFor(() => expect(context.backbone.queue.current?.id).toBe(2));
    disposeAll(context);
  });

  it('applies EQ push updates to the audio graph', async () => {
    const context = setup();
    await context.backbone.start();
    context.fake.emitEqChange({ enabled: true, gains: [6, 0, 0, 0, 0, 0, 0, 0, 0, 0], preset: 'Bass Boost' });
    expect(context.backbone.eq.snapshot.preset).toBe('Bass Boost');
    expect(context.engine.analyser).toBeNull(); // no element connected yet
    context.audio.dispatch('play');
    context.engine.applyEq(context.backbone.eq.snapshot.gains, true);
    expect(context.graph.context().filters[0]?.gain.value).toBe(6);
    disposeAll(context);
  });

  it('persists dynamic volume toggles and target changes', async () => {
    const context = setup();
    await context.backbone.start();
    context.backbone.setDynamicVolume(false);
    await vi.waitFor(() => expect(context.fake.settings.get('dynamic_volume')).toBe('0'));
    context.backbone.setDynamicVolumeTarget(-24);
    await vi.waitFor(() => expect(context.fake.settings.get('dynamic_volume_target')).toBe('-24'));
    expect(context.backbone.getDynamicVolume()).toEqual({ enabled: false, targetDb: -24 });
    disposeAll(context);
  });

  it('stops reacting to native pushes after dispose', async () => {
    const context = setup();
    await context.backbone.start();
    const first = context.backbone.library.all[0];
    if (first === undefined) return;
    context.backbone.playTrack(first);
    await vi.waitFor(() => expect(context.backbone.player.getState().status).toBe('playing'));
    context.backbone.dispose();
    context.engine.dispose();
    const status = context.backbone.player.getState().status;
    context.fake.emitMediaKey('playpause');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(context.backbone.player.getState().status).toBe(status);
  });

  it('imports scan results in batches through the import service', async () => {
    const context = setup();
    await context.backbone.start();
    const scan = await context.backbone.imports.scan('/src');
    expect(scan.files).toEqual(['/src/a.wav']);
    const summary = await context.backbone.imports.importFiles(scan.files);
    expect(summary).toEqual({ imported: 1, skipped: 0, errors: [], error: null });
    disposeAll(context);
  });
});
