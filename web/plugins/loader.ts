import { collectModuleGraph, rewriteModule, resolveRelPath } from '@/plugins/collect';
import { wrapApi } from '@/plugins/api';
import { hookTimeout } from '@/plugins/hooks';
import sandboxSource from '@/plugins/sandbox?raw';

/** Manifest fields the loader reads. The registry only hands over manifests
 *  that passed validation, but `activate` is also called directly by tests and
 *  by bundled builtins, so anything beyond these fields stays `unknown`. */
export interface LoaderManifest {
  main?: string;
  name?: unknown;
  version?: unknown;
  permissions?: unknown;
  provides?: {
    lyrics?: unknown;
    cover?: unknown;
    metadata?: unknown;
    stats?: unknown;
    [capability: string]: unknown;
  } | null;
  [field: string]: unknown;
}

/** One plugin activation request: the (validated) manifest plus the optional
 *  bundled module / user-granted permission list. */
export interface PluginEntry {
  manifest: LoaderManifest;
  granted?: string[];
  builtin?: boolean;
  module?: unknown;
  readFile?: unknown;
}

/** The result of one successful activation. `hooks` is the plugin's own
 *  (untrusted) hooks object; `api` is the permission-wrapped host api. */
export interface LoadedPlugin {
  hooks: Record<string, unknown>;
  deactivate: () => void;
  api?: Record<string, unknown>;
  setGranted?: (next: string[]) => void;
  onCrash?: (fn: (message: string) => void) => void;
}

/** Host services the loader is assembled from (see App.tsx). */
export interface LoaderDeps {
  readFile: (pluginId: string, rel: string) => Promise<unknown>;
  importUrl: (url: string) => Promise<unknown>;
  createApi: (pluginId: string) => Record<string, unknown>;
  onDenied: (pluginId: string, permission: string) => void;
  log?: (pluginId: string, level: string, msg: string) => void;
  hookTimeoutMs?: number;
  apiCallTimeoutMs?: number;
  deactivateGraceMs?: number;
}

export interface PluginLoader {
  activate(pluginId: string, entry: PluginEntry): Promise<LoadedPlugin>;
}

/** `err.message || err` for a caught value without assuming an Error instance. */
function messageOf(err: unknown): string {
  return String((err && (err as { message?: unknown }).message) || err);
}

export function blobUrlForModule(module: { source: string }): string {
  return URL.createObjectURL(new Blob([module.source], { type: 'text/javascript' }));
}

type Executor = {
  wrapped: Record<string, unknown>;
  setGranted: (next: string[]) => void;
  executorApi: Record<string, unknown>;
};

// Host-side permission gate + executor dispatch for a plugin.
// `executorApi` is the real (ungated) api built from the app bridge; every
// worker apiCall is dispatched through `wrappedApi` so the permission proxy
// stays the single gate (a malicious plugin cannot reach the bridge around
// it). `setGranted` re-wraps with a new grant set — used when the user edits
// grants while a worker plugin is active (registry.enable).
function makeExecutor(pluginId: string, entry: { manifest: LoaderManifest; granted?: string[] }, deps: LoaderDeps): Executor {
  const { createApi, onDenied } = deps;
  const { manifest, granted } = entry;
  let currentGranted: string[] = granted || (manifest.permissions as string[] | undefined) || [];
  const executorApi = createApi(pluginId);
  const meta = executorApi && (executorApi.meta as { info?: { id: string; name: string; version: string } } | undefined);
  if (meta && meta.info) {
    meta.info = { id: pluginId, name: manifest.name as string, version: manifest.version as string };
  }
  let wrapped = wrapApi(pluginId, currentGranted, executorApi, (key) => onDenied(pluginId, key));
  return {
    wrapped,
    setGranted(next: string[]) {
      currentGranted = next || [];
      wrapped = wrapApi(pluginId, currentGranted, executorApi, (key) => onDenied(pluginId, key));
    },
    executorApi,
  };
}

function assertProvides(manifest: LoaderManifest, hooks: Record<string, unknown>): void {
  const provides = manifest.provides;
  if (provides?.lyrics && typeof hooks.fetchLyrics !== 'function') {
    throw new Error('missing hook: fetchLyrics');
  }
  if (provides?.cover && typeof hooks.fetchCover !== 'function') {
    throw new Error('missing hook: fetchCover');
  }
  if (provides?.metadata && typeof hooks.fetchMetadata !== 'function') {
    throw new Error('missing hook: fetchMetadata');
  }
}

/** `executorApi.events?.off?.(channel, forward)` without assuming the api has
 *  an events namespace. */
function executorEventsOff(executorApi: Record<string, unknown>, channel: string, forward: (payload: unknown) => void): void {
  const events = executorApi.events as { off?: (channel: string, cb: (payload: unknown) => void) => void } | undefined;
  events?.off?.(channel, forward);
}

/** `executorApi.events?.removeOwner?.(pluginId)`. */
function executorRemoveOwner(executorApi: Record<string, unknown>, pluginId: string): void {
  const events = executorApi.events as { removeOwner?: (ownerId: string) => void } | undefined;
  events?.removeOwner?.(pluginId);
}

export function createLoader(deps: LoaderDeps): PluginLoader {
  const {
    readFile, importUrl,
    hookTimeoutMs = 15000, apiCallTimeoutMs = 10000, deactivateGraceMs = 50,
  } = deps;

  // Direct path: trusted bundled modules (builtins) and importUrl-based
  // modules run in the page realm — they are app code, not user plugins.
  async function runDirect(pluginId: string, manifest: LoaderManifest, granted: string[] | undefined, mainModule: unknown, blobUrls: Set<string>): Promise<LoadedPlugin> {
    if (!mainModule || typeof mainModule !== 'object') {
      throw new Error('activate failed: plugin does not export activate(api)');
    }
    const moduleRecord = mainModule as Record<string, unknown>;
    const activate = moduleRecord.activate;
    if (typeof activate !== 'function') {
      throw new Error('activate failed: plugin does not export activate(api)');
    }
    const ex = makeExecutor(pluginId, { manifest, granted }, deps);
    const hooks = await hookTimeout(
      () => (activate as (this: unknown, api: Record<string, unknown>) => unknown).call(mainModule, ex.wrapped),
      hookTimeoutMs,
    );
    if (!hooks || typeof hooks !== 'object') {
      throw new Error('activate failed: activate(api) must return a hooks object');
    }
    assertProvides(manifest, hooks as Record<string, unknown>);
    return {
      hooks: hooks as Record<string, unknown>,
      deactivate: () => {
        for (const u of blobUrls) URL.revokeObjectURL(u);
        blobUrls.clear();
        // Drop any event-bus listeners the module registered via api.events
        // (owner-tracked by the bus, see hooks.js createEventBus).
        try { executorRemoveOwner(ex.executorApi, pluginId); } catch { /* isolated */ }
        const deactivate = moduleRecord.deactivate;
        if (typeof deactivate === 'function') (deactivate as () => unknown).call(mainModule);
      },
      api: ex.wrapped,
    };
  }

  // Worker path: user plugin modules are blob URLs imported INSIDE a
  // dedicated Web Worker. The worker has no access to the page realm; all
  // privileged calls round-trip through the permission-wrapped executor.
  // The worker is real containment — the 15s hookTimeout host-side may
  // reject while the plugin keeps running, which is safe because it cannot
  // touch the host (that is why it lives in the worker in the first place).
  async function activateWorker(pluginId: string, entry: PluginEntry): Promise<LoadedPlugin> {
    const { manifest, granted } = entry;
    const blobUrls = new Set<string>();
    // The host readFile hands back the file's TEXT (a plain String from the
    // native bridge, or null when the file is missing), while collectModuleGraph
    // expects {source, bytes} so it can enforce its size caps. Passing the raw
    // string through left `file.source` undefined, so every user plugin threw
    // "Cannot read properties of undefined (reading 'length')" inside scanSource
    // and both byte caps silently evaluated to false/NaN.
    const readModule = async (rel: string): Promise<{ source: string; bytes: number } | null | undefined> => {
      const text = await readFile(pluginId, rel);
      if (typeof text !== 'string') return text as { source: string; bytes: number } | null | undefined;
      return { source: text, bytes: new TextEncoder().encode(text).length };
    };
    const graph = await collectModuleGraph(manifest.main as string, readModule);
    if (graph.error) throw new Error(graph.error);
    // collectModuleGraph outputs post-order (deps first); by the time a
    // module is rewritten, its dependencies' final URLs are already in the map.
    const urls = new Map<string, string>();
    for (const mod of graph.modules!) {
      mod.source = rewriteModule(mod.source, (spec) => {
        const rel = resolveRelPath(mod.path, spec);
        const url = rel ? urls.get(rel) : null;
        return url ? { url } : null;
      });
      const url = blobUrlForModule(mod);
      blobUrls.add(url);
      urls.set(mod.path, url);
    }
    const mainUrl = urls.get(manifest.main as string);
    if (!mainUrl) throw new Error(`missing main module: ${manifest.main}`);

    // Worker bootstrap blob: config line first (module top-level reads it),
    // then the sandbox runtime. The worker is a module worker so the entry
    // blob URL is importable from it (same-origin, page-created).
    const config = {
      entry: mainUrl,
      meta: { id: pluginId, name: manifest.name, version: manifest.version },
    };
    const workerSource = `globalThis.__fpSandboxConfig = ${JSON.stringify(config)};\n` + sandboxSource;
    const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
    blobUrls.add(workerUrl);

    const ex = makeExecutor(pluginId, { manifest, granted }, deps);
    let worker: Worker | null = new Worker(workerUrl, { type: 'module' });
    let terminated = false;
    let seq = 0;
    let reportedHooks = new Set<string>();
    interface PendingHook {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
      _timer?: ReturnType<typeof setTimeout>;
    }
    const pendingHooks = new Map<number, PendingHook>(); // seq -> { resolve, reject }
    const hostSubs = new Map<string, { channel: string; forward: (payload: unknown) => void; count: number }>(); // channel -> { forward, count }
    let onActivated: ((names: string[]) => void) | null = null;
    let onActivateError: ((message: string) => void) | null = null;

    const cleanup = () => {
      if (!terminated) {
        terminated = true;
        if (worker) { try { worker.terminate(); } catch { /* */ } }
        worker = null;
        for (const u of blobUrls) URL.revokeObjectURL(u);
        blobUrls.clear();
        for (const sub of hostSubs.values()) {
          try { executorEventsOff(ex.executorApi, sub.channel, sub.forward); } catch { /* */ }
        }
        hostSubs.clear();
      }
      for (const p of pendingHooks.values()) p.reject(new Error('plugin worker terminated'));
      pendingHooks.clear();
    };

    const send = (msg: Record<string, unknown>): void => {
      if (terminated || !worker) throw new Error('plugin worker terminated');
      worker.postMessage(msg);
    };

    // postMessage will throw DataCloneError when the host result is not
    // structured-cloneable (a DOM node reached the boundary through a custom
    // api). Swallowing that used to leave the worker's api promise pending
    // forever, so a failed reply is replaced with an error reply; only a
    // terminated worker (nothing to tell) is silently ignored.
    const replyApiResult = (replySeq: number, payload: Record<string, unknown>): void => {
      try {
        send(payload);
        return;
      } catch (err) {
        if (payload && payload.error) return; // error reply itself failed: worker gone
        const detail = String((err && ((err as { message?: unknown; name?: unknown }).message || (err as { name?: unknown }).name)) || err);
        try {
          send({ type: 'apiResult', seq: replySeq, error: `api result not transferable: ${detail}` });
        } catch { /* worker already gone */ }
      }
    };

    const handleApiCall = async (msg: Record<string, unknown>): Promise<void> => {
      const dot = msg.method ? (msg.method as string).indexOf('.') : -1;
      const ns = dot === -1 ? null : (msg.method as string).slice(0, dot);
      const method = dot === -1 ? null : (msg.method as string).slice(dot + 1);
      let reply: Record<string, unknown>;
      try {
        const namespace = ns ? (ex.wrapped[ns] as Record<string, unknown> | undefined) : null;
        const fn = namespace && method ? namespace[method] : null;
        if (typeof fn !== 'function') throw new Error(`unknown api method: ${String(msg.method)}`);
        // A host call that never settles (bridge/native round-trip) must not
        // hang the plugin's promise: bound it and answer with an error result.
        const result = await hookTimeout(
          () => (fn as (...args: unknown[]) => unknown)(...(Array.isArray(msg.args) ? msg.args : [])),
          apiCallTimeoutMs,
        );
        reply = { type: 'apiResult', seq: msg.seq, result: result === undefined ? null : result };
      } catch (err) {
        const raw = messageOf(err);
        const message = raw === 'hook timeout' ? `api call timeout: ${String(msg.method)}` : raw;
        reply = { type: 'apiResult', seq: msg.seq, error: message };
      }
      replyApiResult(msg.seq as number, reply);
    };

    const handleEventsOn = (channel: string): void => {
      const sub = hostSubs.get(channel);
      if (sub) { sub.count += 1; return; }
      const forward = (payload: unknown): void => {
        try { send({ type: 'event', channel, payload }); } catch { /* worker gone */ }
      };
      try {
        // Permission gate: events:on/off require player:read. A denied
        // subscription is dropped silently here — onDenied already logged it
        // and the plugin simply never receives events.
        const eventApi = ex.wrapped.events as { on(channel: string, cb: (payload: unknown) => void): void };
        eventApi.on(channel, forward);
        hostSubs.set(channel, { channel, forward, count: 1 });
      } catch { /* permission denied */ }
    };

    const handleEventsOff = (channel: string): void => {
      const sub = hostSubs.get(channel);
      if (!sub) return;
      sub.count -= 1;
      if (sub.count <= 0) {
        hostSubs.delete(channel);
        try { executorEventsOff(ex.executorApi, channel, sub.forward); } catch { /* */ }
      }
    };

    const handleHookResult = (msg: Record<string, unknown>): void => {
      const p = pendingHooks.get(msg.seq as number);
      if (!p) return;
      pendingHooks.delete(msg.seq as number);
      if (p._timer) clearTimeout(p._timer);
      if (msg.error) p.reject(new Error(msg.error as string));
      else p.resolve(msg.result);
    };

    // Post-activation crash channel: the registry marks the plugin as
    // error-ed so the UI stops showing a dead worker as active.
    let crashHandler: ((message: string) => void) | null = null;

    worker.onmessage = (e: MessageEvent) => {
      const rawMsg: unknown = e && e.data;
      if (!rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as Record<string, unknown>;
      switch (msg.type as string | undefined) {
        case 'apiCall': handleApiCall(msg); break;
        case 'eventsOn': handleEventsOn(msg.channel as string); break;
        case 'eventsOff': handleEventsOff(msg.channel as string); break;
        case 'activated':
          if (onActivated) onActivated((msg.hooks || []) as string[]);
          break;
        case 'activateError':
          if (onActivateError) onActivateError(String(msg.error || 'activate failed'));
          break;
        case 'hookResult': handleHookResult(msg); break;
        case 'log': deps.log?.(pluginId, msg.level as string, msg.msg as string); break;
        case 'deactivated': break; // host terminates after deactivateGraceMs
        default: break;
      }
    };
    worker.onerror = (e: ErrorEvent) => {
      const message = String((e && (e.message || e.error)) || 'worker error');
      if (!reportedHooks.size && onActivateError) onActivateError(message);
      else {
        for (const p of pendingHooks.values()) {
          if (p._timer) clearTimeout(p._timer);
          p.reject(new Error(message));
        }
        pendingHooks.clear();
        cleanup();
        if (crashHandler) crashHandler(message);
      }
    };

    // Handshake: activate -> activated/activateError, bounded by hookTimeout.
    const handshake = new Promise<Record<string, unknown>>((resolve, reject) => {
      onActivated = (names: string[]) => {
        reportedHooks = new Set(names);
        if (manifest.provides?.lyrics && !reportedHooks.has('fetchLyrics')) {
          reject(new Error('missing hook: fetchLyrics'));
          return;
        }
        if (manifest.provides?.cover && !reportedHooks.has('fetchCover')) {
          reject(new Error('missing hook: fetchCover'));
          return;
        }
        if (manifest.provides?.metadata && !reportedHooks.has('fetchMetadata')) {
          reject(new Error('missing hook: fetchMetadata'));
          return;
        }
        const remote: Record<string, (hookPayload: unknown) => Promise<unknown>> = {};
        for (const name of reportedHooks) {
          remote[name] = (hookPayload) => invokeHook(name, hookPayload);
        }
        resolve(remote);
      };
      onActivateError = (message: string) => reject(new Error(message));
    });

    const invokeHook = (name: string, payload: unknown): Promise<unknown> => {
      if (!reportedHooks.has(name)) {
        return Promise.reject(new Error(`hook missing: ${name}`));
      }
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const pending: PendingHook = { resolve, reject };
        pendingHooks.set(id, pending);
        try {
          send({ type: 'invokeHook', hook: name, seq: id, payload });
        } catch (err) {
          pendingHooks.delete(id);
          reject(err);
          return;
        }
        // Host-side timeout mirrors the registry's: the worker result may
        // arrive late (contained — it is sandboxed), but the pending slot
        // must not leak. A late result is discarded by handleHookResult.
        pending._timer = setTimeout(() => {
          if (!pendingHooks.delete(id)) return;
          reject(new Error('hook timeout'));
          // A hook that never settles is a hung worker, not just a slow one:
          // terminate it (revoking its blobs), reject every other pending hook
          // wait, and let the registry mark the record error-ed through the
          // crash channel so later calls stop dispatching into a dead worker.
          cleanup();
          if (crashHandler) crashHandler('hook timeout');
        }, hookTimeoutMs);
      });
    };

    let hooks: Record<string, unknown>;
    try {
      send({ type: 'activate', pluginId });
      hooks = await hookTimeout(() => handshake, hookTimeoutMs);
    } catch (err) {
      cleanup();
      throw err;
    }

    return {
      hooks,
      deactivate: () => {
        if (terminated) return;
        try { worker?.postMessage({ type: 'deactivate' }); } catch { /* */ }
        // Grace period lets the worker run mainModule.deactivate?.() before
        // hard termination. The worker is sandboxed, so even a hung
        // deactivate cannot harm the host — terminating is safe.
        setTimeout(() => {
          for (const sub of hostSubs.values()) {
            try { executorEventsOff(ex.executorApi, sub.channel, sub.forward); } catch { /* */ }
          }
          hostSubs.clear();
          try { executorRemoveOwner(ex.executorApi, pluginId); } catch { /* */ }
          cleanup();
        }, deactivateGraceMs);
      },
      api: ex.wrapped,
      setGranted: (next: string[]) => { ex.setGranted(next); },
      onCrash: (fn: (message: string) => void) => { crashHandler = fn; },
    };
  }

  async function activate(pluginId: string, entry: PluginEntry): Promise<LoadedPlugin> {
    const { manifest, builtin, module: builtinModule, granted } = entry;
    if (builtinModule) {
      return runDirect(pluginId, manifest, granted, builtinModule, new Set());
    }
    if (builtin) {
      // Builtin flagged but no bundled module: load via manifest.main.
      const blobUrls = new Set<string>();
      const mainModule = await importUrl(manifest.main as string);
      return runDirect(pluginId, manifest, granted, mainModule, blobUrls);
    }
    return activateWorker(pluginId, entry);
  }

  return { activate };
}
