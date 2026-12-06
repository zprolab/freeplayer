import { describe, it, expect, vi } from 'vitest';
import { PlaybackEngine, type AudioTrack } from '@/domain/playback/engine';
import { createFakeAudioElement, createFakeGraph } from '@/domain/playback/test-doubles';

function makeEngine() {
  const handle = createFakeAudioElement();
  handle.setDuration(100);
  const graph = createFakeGraph();
  const originalSetGainDb = graph.graph.setGainDb.bind(graph.graph);
  const setGainDb = vi.fn((db) => originalSetGainDb(db));
  graph.graph.setGainDb = setGainDb;
  const engine = new PlaybackEngine({
    createElement: () => handle.element,
    bridge: { playStart: vi.fn(async () => 7), playEnd: vi.fn(async () => {}) },
    graph: graph.graph,
  });
  return { engine, setGainDb };
}

// The fixture omits columns the gain path never reads (`duration` etc.), which
// the engine tolerates at runtime; assert it to the declared row shape.
const measured = {
  id: 1, title: 'Loud', file_path: '/lib/loud.flac',
  loudness_lufs: -22.4, loudness_peak: 0.5, replaygain_gain: -2,
} as unknown as AudioTrack;

describe('PlaybackEngine dynamic volume', () => {
  it('applies the measured gain while the feature is enabled', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    // -18 − (-22.4) = +4.4 dB, peak 0.5 leaves plenty of headroom.
    expect(setGainDb).toHaveBeenLastCalledWith(4.4);
  });

  it('uses the target at play time, so a changed target applies to the next track', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -14 });
    // Lower peak headroom than the default fixture, so the requested +8.4 dB is
    // not capped by the -1 dBFS ceiling.
    await engine.play({ ...measured, loudness_peak: 0.2 });
    expect(setGainDb).toHaveBeenLastCalledWith(8.4);
  });

  it('falls back to the file ReplayGain tag while disabled', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: false, targetDb: -18 });
    await engine.play(measured);
    expect(setGainDb).toHaveBeenLastCalledWith(-2);
  });

  it('falls back to the tag for a track that has no measurement yet', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ ...measured, loudness_lufs: null, loudness_peak: null });
    expect(setGainDb).toHaveBeenLastCalledWith(-2);
  });

  it('applies no gain when there is neither a measurement nor a tag', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ id: 2, title: 'x', file_path: '/lib/x.mp3' } as unknown as AudioTrack);
    expect(setGainDb).toHaveBeenLastCalledWith(0);
  });

  it('re-applies the gain when the target changes for the loaded track', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    setGainDb.mockClear();

    engine.setNormalization({ enabled: true, targetDb: -20 });
    expect(setGainDb).not.toHaveBeenCalled(); // caller supplies the row
    engine.refreshGain(measured);
    expect(setGainDb).toHaveBeenLastCalledWith(2.4);
  });

  it('refreshGain without a row falls back to the last played track', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    setGainDb.mockClear();

    engine.setNormalization({ enabled: false });
    engine.refreshGain();
    expect(setGainDb).toHaveBeenLastCalledWith(-2);
  });

  it('a measurement that lands while playing is picked up through refreshGain', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ ...measured, loudness_lufs: null, loudness_peak: null });
    expect(setGainDb).toHaveBeenLastCalledWith(-2);

    // SET_TRACK_FIELDS replaces the row; App passes the fresh copy.
    engine.refreshGain({ ...measured, loudness_lufs: -20, loudness_peak: 0.4 });
    expect(setGainDb).toHaveBeenLastCalledWith(2);
  });

  it('a junk target cannot poison the graph gain', async () => {
    const { engine, setGainDb } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: 'nonsense' as unknown as number });
    await engine.play(measured);
    // parse fallback: -18 reference, not NaN.
    expect(setGainDb).toHaveBeenLastCalledWith(4.4);
  });

  it('gainForTrack reports the gain without playing', () => {
    const { engine } = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    expect(engine.gainForTrack(measured).gainDb).toBe(4.4);
    engine.setNormalization({ enabled: false });
    expect(engine.gainForTrack(measured).gainDb).toBe(-2);
  });
});
