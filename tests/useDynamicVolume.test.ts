import { resetSettingsCacheForTests } from '@/platform/settings';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Same lightweight React harness as useTraySettings.test.ts: effects and state
// are driven by call order so the load effect, the auto-sweep effect and the
// change handlers can be exercised without a DOM renderer.
const { hookState, dispatch, playerState } = vi.hoisted(() => ({
  hookState: {
    effects: [] as Array<() => void>,
    refs: [] as Array<{ current: unknown }>,
    refIndex: 0,
    states: [] as Array<{ value: unknown }>,
    stateIndex: 0,
  },
  dispatch: vi.fn(),
  playerState: { currentTrack: null as { id: number } | null },
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (cb) => { hookState.effects.push(cb); },
    useCallback: (fn) => fn,
    useRef: (init) => {
      const idx = hookState.refIndex++;
      if (!hookState.refs[idx]) hookState.refs[idx] = { current: init };
      return hookState.refs[idx];
    },
    useState: (init) => {
      const idx = hookState.stateIndex++;
      if (!hookState.states[idx]) {
        hookState.states[idx] = { value: typeof init === 'function' ? init() : init };
      }
      return [hookState.states[idx].value, (v) => { hookState.states[idx].value = v; }];
    },
  };
});

vi.mock('@/shell/PlayerProvider', () => ({
  usePlayer: () => ({ dispatch, state: playerState }),
}));

import { useDynamicVolume } from '@/features/playback/useDynamicVolume';

// Window bridge surface these tests drive. BridgeGlobal types every RPC as
// `unknown`, so describe the methods installed/asserted here structurally.
type FreeplayerHost = {
  getSetting: (key: string) => Promise<unknown>;
  setSetting: (payload: { key: string; value: string }) => Promise<unknown>;
  loudnessStatus: () => Promise<unknown>;
  analyzeLoudness: (options: unknown) => Promise<unknown>;
};

const fp = window.freeplayer as unknown as FreeplayerHost;

function reset() {
  hookState.effects = [];
  hookState.refs = [];
  hookState.refIndex = 0;
  hookState.states = [];
  hookState.stateIndex = 0;
  dispatch.mockClear();
}

function mount() {
  reset();
  return useDynamicVolume();
}

// Re-call the hook with the persisted state/ref slots, as a re-render would.
function update() {
  hookState.effects = [];
  hookState.refIndex = 0;
  hookState.stateIndex = 0;
  return useDynamicVolume();
}

const slot = (i: number) => hookState.states[i]?.value;

async function flush(times = 6) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  resetSettingsCacheForTests();
  reset();
  playerState.currentTrack = null;
  fp.getSetting = vi.fn(async (key) => {
    if (key === 'dynamic_volume') return '1';
    if (key === 'dynamic_volume_target') return '-16';
    return null;
  });
  fp.setSetting = vi.fn(async () => true);
  fp.loudnessStatus = vi.fn(async () => ({ total: 10, measured: 4, pending: 6 }));
  fp.analyzeLoudness = vi.fn(async () => ({
    total: 10, measured: 10, pending: 0, analyzed: 6, failed: 0, updated: [],
  }));
});

describe('useDynamicVolume', () => {
  it('loads the stored toggle, target and coverage on mount', async () => {
    mount();
    hookState.effects[2]();
    await flush();

    expect(slot(0)).toBe(true);              // loaded
    expect(slot(1)).toBe(true);              // enabled
    expect(slot(2)).toBe(-16);               // target
    expect(slot(3)).toEqual({ total: 10, measured: 4, pending: 6, failed: 0 });
    // A re-render is what computes the derived percentage; the harness only
    // updates state slots, so read it from the next render.
    expect(update().percent).toBe(40);
    expect(fp.loudnessStatus).toHaveBeenCalled();
  });

  it('falls back to the -18 LUFS reference for junk settings', async () => {
    fp.getSetting = vi.fn(async (key) => (
      key === 'dynamic_volume_target' ? 'nonsense' : null
    ));
    mount();
    hookState.effects[2]();
    await flush();
    expect(slot(1)).toBe(false);
    expect(slot(2)).toBe(-18);
  });

  it('persists the toggle and rolls back when the shell rejects the write', async () => {
    const handlers = mount();
    hookState.effects[2]();
    await flush();

    await handlers.changeEnabled(false);
    expect(fp.setSetting).toHaveBeenCalledWith({ key: 'dynamic_volume', value: '0' });
    expect(slot(1)).toBe(false);

    fp.setSetting = vi.fn(async () => false);
    await handlers.changeEnabled(true);
    expect(slot(1)).toBe(false); // rejected → rolled back
    expect(slot(5)).toMatch(/Could not save/);
  });

  it('clamps and persists the target level', async () => {
    const handlers = mount();
    hookState.effects[2]();
    await flush();

    await handlers.changeTarget(-99);
    expect(slot(2)).toBe(-30);
    expect(fp.setSetting).toHaveBeenLastCalledWith({
      key: 'dynamic_volume_target', value: '-30',
    });

    await handlers.changeTarget(-12);
    expect(slot(2)).toBe(-12);
    expect(fp.setSetting).toHaveBeenLastCalledWith({
      key: 'dynamic_volume_target', value: '-12',
    });
  });

  it('sweeps the library when the feature is enabled, applying measured rows', async () => {
    fp.analyzeLoudness = vi.fn(async () => ({
      total: 2, measured: 2, pending: 0, analyzed: 2, failed: 0,
      updated: [
        { id: 1, loudness_lufs: -19.5, loudness_peak: 0.8 },
        { id: 2, loudness_lufs: -16.2, loudness_peak: 0.6 },
      ],
    }));

    mount();
    hookState.effects[2]();
    await flush();

    // Re-render so the auto-sweep effect sees the loaded state.
    update();
    expect(hookState.effects).toHaveLength(4);
    hookState.effects[3]();
    await flush(12);

    expect(fp.analyzeLoudness).toHaveBeenCalledWith({ limit: 2, retryFailed: false });
    expect(slot(3)).toEqual({ total: 2, measured: 2, pending: 0, failed: 0 });
    expect(slot(4)).toBe(false); // analyzing finished
    expect(dispatch).toHaveBeenCalledWith({
      type: 'SET_TRACK_FIELDS',
      payload: { id: 1, fields: { loudness_lufs: -19.5, loudness_peak: 0.8 } },
    });
    expect(dispatch).toHaveBeenCalledWith({
      type: 'SET_TRACK_FIELDS',
      payload: { id: 2, fields: { loudness_lufs: -16.2, loudness_peak: 0.6 } },
    });
  });

  it('asks the shell to measure the playing track first', async () => {
    playerState.currentTrack = { id: 42 };
    mount();
    hookState.effects[2]();      // load settings
    await flush();
    update();
    hookState.effects[1]();      // mirror currentTrack into the ref
    hookState.effects[3]();      // auto-sweep
    await flush(12);

    expect(fp.analyzeLoudness).toHaveBeenCalledWith({
      limit: 2, retryFailed: false, trackId: 42,
    });
  });

  it('does not start a second sweep while one is running', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    fp.analyzeLoudness = vi.fn(async () => {
      await gate;
      return { total: 1, measured: 1, pending: 0, analyzed: 1, updated: [] };
    });

    const handlers = mount();
    hookState.effects[2]();
    await flush();

    const first = handlers.scanNow();
    handlers.scanNow(); // ignored: runningRef is set
    expect(fp.analyzeLoudness).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(fp.analyzeLoudness).toHaveBeenCalledTimes(1);
  });

  it('retries failed measurements only for an explicit "Analyze now"', async () => {
    mount();
    hookState.effects[2]();
    await flush();
    // Re-render so enabledRef (read by onTracksImported) reflects the loaded
    // setting, as it would after the settings promise resolves in the app; the
    // first effect is the one that mirrors `enabled` into the ref.
    const handlers = update();
    hookState.effects[0]();

    await handlers.scanNow();
    expect(fp.analyzeLoudness).toHaveBeenCalledWith({ limit: 2, retryFailed: true });

    // An import should measure the new rows without retrying old failures.
    vi.mocked(fp.analyzeLoudness).mockClear();
    handlers.onTracksImported();
    await flush();
    expect(fp.analyzeLoudness).toHaveBeenCalledWith({ limit: 2, retryFailed: false });
  });

  it('reports a failed batch instead of leaving the page on "Analyzing…"', async () => {
    fp.analyzeLoudness = vi.fn(async () => { throw new Error('bridge down'); });
    const handlers = mount();
    hookState.effects[2]();
    await flush();

    await handlers.scanNow();
    expect(slot(4)).toBe(false);
    expect(slot(5)).toMatch(/Could not analyze/);
  });
});
