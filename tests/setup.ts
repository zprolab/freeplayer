// vitest global setup — mock window.freeplayer IPC bridge
class MockAudioContext {
  state: string;
  destination: Record<string, never>;
  currentTime: number;
  _listeners: Map<unknown, Set<() => void>>;
  constructor() {
    this.state = 'running';
    this.destination = {};
    this.currentTime = 0;
    this._listeners = new Map();
  }
  addEventListener(type, cb) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type)?.add(cb);
  }
  removeEventListener(type, cb) {
    this._listeners.get(type)?.delete(cb);
  }
  // Test helper: drive the context's statechange surface the way WebKit does
  // when the system takes the output device away.
  emitStateChange(state) {
    if (state) this.state = state;
    for (const cb of this._listeners.get('statechange') || []) cb();
  }
  createAnalyser() { return { fftSize: 2048, smoothingTimeConstant: 0.65, minDecibels: -90, maxDecibels: -10, frequencyBinCount: 1024, connect() {}, disconnect() {} }; }
  createGain() { return { gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime() {} }, connect() {}, disconnect() {} }; }
  createBiquadFilter() {
    return {
      type: '',
      frequency: { value: 0 },
      Q: { value: 0 },
      gain: { value: 0, cancelScheduledValues() {}, setTargetAtTime() {} },
      connect() {}, disconnect() {},
    };
  }
  createMediaElementSource() { return { connect() {}, disconnect() {} }; }
  resume() {}
  close() {}
}

global.window = {
  AudioContext: MockAudioContext,
  webkitAudioContext: MockAudioContext,
  freeplayer: {
    getTracks: async () => [],
    getTrack: async () => null,
    updateTrack: async () => {},
    deleteTrack: async () => {},
    getCover: async () => null,
    getLrc: async () => null,
    saveLrcContent: async () => ({ success: false }),
    saveCover: async () => ({ success: false }),
    resetTrackFromFile: async () => ({ success: true }),
    httpGetJson: async () => ({ ok: false, status: 404, error: 'not mocked' }),
    getStats: async () => ({ totalTime: 0, totalPlays: 0, uniqueTracksPlayed: 0, topTracks: [], topArtists: [], dailyStats: [] }),
    getPlayHistory: async () => [],
    loudnessStatus: async () => ({ total: 0, measured: 0, pending: 0 }),
    analyzeLoudness: async () => ({
      total: 0, measured: 0, pending: 0, analyzed: 0, failed: 0, updated: [],
    }),
    playStart: async () => 1,
    playEnd: async () => {},
    getSetting: async () => null,
    setSetting: async () => {},
    // createPlaylist resolves to a bare row id (the host contract); returning a
    // dict here is what let the wrong shape survive in the app for a release.
    createPlaylist: async () => 1,
    getPlaylists: async () => [],
    getPlaylistTracks: async () => [],
    addToPlaylist: async () => {},
    removeFromPlaylist: async () => {},
    deletePlaylist: async () => {},
    renamePlaylist: async () => {},
    isSetup: async () => ({ setup: true, libraryDir: '/test/lib' }),
    resetDatabase: async () => {},
    importDialog: async () => ({ canceled: true }),
    scanDirectory: async () => [],
    importFiles: async () => ({ imported: 0, errors: [] }),
    selectLibraryDir: async () => ({ canceled: true }),
    getTotalDuration: async () => 0,
    listPlugins: async () => [],
    readPluginFile: async () => null,
    uninstallPlugin: async () => {},
    openPluginsDir: async () => {},
  },
} as unknown as Window & typeof globalThis;

// Worker mock for the plugin sandbox: the loader creates a module Worker per
// user plugin; tests drive the activation handshake by emitting messages on
// the captured instance. See tests/plugins/loader.test.ts.
class MockWorker {
  static instances: MockWorker[] = [];
  static reset() { MockWorker.instances.length = 0; }
  url: string | URL;
  options: WorkerOptions;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message: string }) => void) | null;
  terminated: boolean;
  sent: unknown[];
  constructor(url, options) {
    this.url = url;
    this.options = options || {};
    this.onmessage = null;
    this.onerror = null;
    this.terminated = false;
    this.sent = [];
    MockWorker.instances.push(this);
  }
  postMessage(data) { this.sent.push(data); }
  terminate() { this.terminated = true; }
  // Test helpers: simulate worker -> host messages.
  emit(data) { if (this.onmessage) this.onmessage({ data }); }
  fail(error) { if (this.onerror) this.onerror({ message: error }); }
}
globalThis.Worker = MockWorker as unknown as typeof Worker;
