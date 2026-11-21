import { describe, it, expect, vi, beforeEach } from 'vitest';

// Dynamic volume: the playback half. The maths is covered in loudness.test.js;
// this file checks the wiring — that play() uses the measured gain, that the
// tag is the fallback, and that a settings change re-applies the gain to the
// track that is already loaded.

vi.mock('@/features/playback/audio', () => ({
  audioEngine: {
    setGain: vi.fn(),
    setVolume: vi.fn(),
    connect: vi.fn(() => null),
    resume: vi.fn(),
    dispose: vi.fn(),
  },
}));

import { audioEngine } from '@/features/playback/audio';
import { PlaybackEngine } from '@/features/playback/engine';

function makeAudio() {
  return {
    src: '', volume: 1, currentTime: 0, duration: 100, paused: true, error: null,
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
}

const measured = {
  id: 1, title: 'Loud', file_path: '/lib/loud.flac',
  loudness_lufs: -22.4, loudness_peak: 0.5, replaygain_gain: -2,
};

function makeEngine() {
  return new PlaybackEngine({
    audio: makeAudio(),
    bridge: { playStart: vi.fn(async () => 7), playEnd: vi.fn(async () => {}) },
  });
}

beforeEach(() => {
  audioEngine.setGain.mockClear();
  audioEngine.setVolume.mockClear();
  audioEngine.connect.mockClear();
  audioEngine.resume.mockClear();
});

describe('PlaybackEngine dynamic volume', () => {
  it('applies the measured gain while the feature is enabled', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    // -18 − (-22.4) = +4.4 dB, peak 0.5 leaves plenty of headroom.
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(4.4);
  });

  it('uses the target at play time, so a changed target applies to the next track', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -14 });
    // Lower peak headroom than the default fixture, so the requested +8.4 dB is
    // not capped by the -1 dBFS ceiling.
    await engine.play({ ...measured, loudness_peak: 0.2 });
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(8.4);
  });

  it('falls back to the file ReplayGain tag while disabled', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: false, targetDb: -18 });
    await engine.play(measured);
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(-2);
  });

  it('falls back to the tag for a track that has no measurement yet', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ ...measured, loudness_lufs: null, loudness_peak: null });
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(-2);
  });

  it('applies no gain when there is neither a measurement nor a tag', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ id: 2, title: 'x', file_path: '/lib/x.mp3' });
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(0);
  });

  it('re-applies the gain when the target changes for the loaded track', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    audioEngine.setGain.mockClear();

    engine.setNormalization({ enabled: true, targetDb: -20 });
    expect(audioEngine.setGain).not.toHaveBeenCalled(); // caller supplies the row
    engine.refreshGain(measured);
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(2.4);
  });

  it('refreshGain without a row falls back to the last played track', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play(measured);
    audioEngine.setGain.mockClear();

    engine.setNormalization({ enabled: false });
    engine.refreshGain();
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(-2);
  });

  it('a measurement that lands while playing is picked up through refreshGain', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    await engine.play({ ...measured, loudness_lufs: null, loudness_peak: null });
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(-2);

    // SET_TRACK_FIELDS replaces the row; App passes the fresh copy.
    engine.refreshGain({ ...measured, loudness_lufs: -20, loudness_peak: 0.4 });
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(2);
  });

  it('a junk target cannot poison the graph gain', async () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: 'nonsense' });
    await engine.play(measured);
    // parse fallback: -18 reference, not NaN.
    expect(audioEngine.setGain).toHaveBeenLastCalledWith(4.4);
  });

  it('gainForTrack reports the gain without playing', () => {
    const engine = makeEngine();
    engine.setNormalization({ enabled: true, targetDb: -18 });
    expect(engine.gainForTrack(measured)).toBe(4.4);
    engine.setNormalization({ enabled: false });
    expect(engine.gainForTrack(measured)).toBe(-2);
  });
});
