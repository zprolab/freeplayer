// Worker-side plugin runtime.
//
// This file is embedded (as raw source) into a worker blob by loader.js:
//   blob = new Blob([configLine + sandboxSource], { type: 'text/javascript' })
//   new Worker(blobUrl, { type: 'module' })
//
// It runs INSIDE a Web Worker, fully isolated from the page realm. The
// plugin module graph it imports (blob URLs) has NO access to
// window.freeplayer, the DOM, page globals or eval of page scope — all
// privileged api calls are round-tripped to the host via postMessage and
// gated there by the permission proxy. Everything in this file is
// self-contained: no imports, no page APIs.
//
// Message protocol (host <-> worker):
//   host -> worker:
//     { type: 'activate', pluginId }            trigger import + activate
//     { type: 'invokeHook', hook, seq, payload } invoke one reported hook
//     { type: 'deactivate' }                    run mainModule.deactivate?.()
//     { type: 'apiResult', seq, result, error } response to an apiCall
//     { type: 'event', channel, payload }       forwarded app event
//   worker -> host:
//     { type: 'activated', hooks: [names] }     activation succeeded
//     { type: 'activateError', error }          activation failed
//     { type: 'hookResult', seq, result, error } hook invocation result
//     { type: 'apiCall', seq, method, args }    execute api.<method> host-side
//     { type: 'eventsOn', channel }             plugin registered a listener
//     { type: 'eventsOff', channel }            plugin removed last listener
//     { type: 'log', level, msg }               plugin log line
//
// The config line (prepended by the host) must define __fpSandboxConfig:
//   { entry: <blob url of the plugin main module>, meta: { id, name, version } }
  // The host prepends this global into the worker scope.
const rawConfig = (globalThis as unknown as { __fpSandboxConfig?: unknown }).__fpSandboxConfig;
if (!rawConfig || typeof (rawConfig as { entry?: unknown }).entry !== 'string') {
  throw new Error('sandbox: missing __fpSandboxConfig.entry');
}
const config = rawConfig as { entry: string; meta: { id?: unknown; name?: unknown; version?: unknown } };

const HOOK_NAMES = [
  'fetchLyrics', 'fetchCover', 'fetchMetadata',
  'onTrackChanged', 'onPlaybackChanged',
];

// Namespaces/methods the plugin may call; each maps to a host round-trip.
const API_METHODS: Record<string, string[]> = {
  http: ['getJson', 'getBase64'],
  player: ['getState', 'getTrack', 'play', 'pause', 'seek', 'next', 'previous', 'setVolume'],
  audio: ['getSource'],
  metadata: ['getTrackInfo', 'getLyrics', 'getCover', 'saveLyrics', 'saveCover', 'updateTrack', 'removeLyrics'],
  settings: ['get', 'set'],
  pluginSettings: ['get', 'set'],
};

type EventCallback = (payload: unknown) => void;

interface SandboxEvents {
  on(channel: string, cb: EventCallback): void;
  off(channel: string, cb: EventCallback): void;
}

interface SandboxApi {
  events: SandboxEvents;
  log(level: string, msg: string): void;
  meta: { info: Record<string, unknown> };
  [member: string]: unknown;
}

let seq = 0;
const pendingApi = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>(); // seq -> { resolve, reject }
const eventCbs = new Map<string, Set<EventCallback>>(); // channel -> Set<cb>
let mainModule: Record<string, unknown> | null = null;
let hooks: Record<string, unknown> | null = null;

function post(msg: Record<string, unknown>): void {
  globalThis.postMessage(msg);
}

/** `err.message || err` for a caught value without assuming an Error instance. */
function messageOf(err: unknown): string {
  return String((err && (err as { message?: unknown }).message) || err);
}

function makeApiShim(): SandboxApi {
  const api: Record<string, unknown> = {};
  for (const [ns, methods] of Object.entries(API_METHODS)) {
    const namespace: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const method of methods) {
      namespace[method] = (...args: unknown[]) => new Promise((resolve, reject) => {
        const id = ++seq;
        pendingApi.set(id, { resolve, reject });
        post({ type: 'apiCall', seq: id, method: `${ns}.${method}`, args });
      });
    }
    api[ns] = namespace;
  }
  // events are handled locally (callbacks cannot cross the postMessage
  // boundary); the host forwards { type: 'event' } messages after gating the
  // subscription permission (events:on/off require player:read).
  api.events = {
    on(channel: string, cb: unknown) {
      if (typeof cb !== 'function') return;
      if (!eventCbs.has(channel)) eventCbs.set(channel, new Set());
      const set = eventCbs.get(channel)!;
      set.add(cb as EventCallback);
      if (set.size === 1) post({ type: 'eventsOn', channel });
    },
    off(channel: string, cb: unknown) {
      const set = eventCbs.get(channel);
      if (!set) return;
      set.delete(cb as EventCallback);
      if (set.size === 0) {
        eventCbs.delete(channel);
        post({ type: 'eventsOff', channel });
      }
    },
  };
  api.log = (level: string, msg: string) => post({ type: 'log', level, msg });
  api.meta = { info: { id: config.meta.id, name: config.meta.name, version: config.meta.version } };
  return api as SandboxApi;
}

function handleActivate(pluginId: string): void {
  (async () => {
    const mod: unknown = await import(config.entry);
    mainModule = mod as Record<string, unknown>;
    if (typeof mainModule.activate !== 'function') {
      throw new Error('activate failed: plugin does not export activate(api)');
    }
    const activate = mainModule.activate as (this: unknown, api: SandboxApi) => unknown;
    const result = await activate.call(mainModule, makeApiShim());
    if (!result || typeof result !== 'object') {
      throw new Error('activate failed: activate(api) must return a hooks object');
    }
    const collected: Record<string, unknown> = {};
    const names: string[] = [];
    const resultRecord = result as Record<string, unknown>;
    for (const name of HOOK_NAMES) {
      if (typeof resultRecord[name] === 'function') {
        collected[name] = resultRecord[name];
        names.push(name);
      }
    }
    hooks = collected;
    post({ type: 'activated', hooks: names, pluginId });
  })().catch((err) => {
    post({ type: 'activateError', error: messageOf(err) });
  });
}

(globalThis as unknown as { onmessage: ((event: { data?: unknown }) => void) | null }).onmessage = (event) => {
  const rawMsg = event && event.data;
  if (!rawMsg || typeof rawMsg !== 'object') return;
  const msg = rawMsg as Record<string, unknown>;
  switch (msg.type as string | undefined) {
    case 'activate':
      handleActivate(msg.pluginId as string);
      break;
    case 'invokeHook': {
      const hook = msg.hook as string;
      const hookSeq = msg.seq as number;
      const payload = msg.payload;
      const fn = hooks && hooks[hook];
      if (typeof fn !== 'function') {
        post({ type: 'hookResult', seq: hookSeq, error: `hook missing: ${hook}` });
        return;
      }
      Promise.resolve()
        .then(() => (fn as (hookPayload: unknown) => unknown)(payload))
        .then((result) => post({ type: 'hookResult', seq: hookSeq, result: result === undefined ? null : result }))
        .catch((err) => post({ type: 'hookResult', seq: hookSeq, error: messageOf(err) }));
      break;
    }
    case 'deactivate':
      try {
        if (mainModule && typeof mainModule.deactivate === 'function') {
          (mainModule.deactivate as (this: unknown) => unknown).call(mainModule);
        }
      } catch { /* isolated */ }
      post({ type: 'deactivated' });
      break;
    case 'apiResult': {
      const p = pendingApi.get(msg.seq as number);
      if (!p) return;
      pendingApi.delete(msg.seq as number);
      if (msg.error) p.reject(new Error(msg.error as string));
      else p.resolve(msg.result);
      break;
    }
    case 'event': {
      const set = eventCbs.get(msg.channel as string);
      if (!set) return;
      for (const cb of [...set]) {
        try { cb(msg.payload); } catch { /* plugin listener error is isolated */ }
      }
      break;
    }
    default:
      break;
  }
};
