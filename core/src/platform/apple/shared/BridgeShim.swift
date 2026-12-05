// FreePlayer — injected renderer bridge script (host adapter).
//
// GENERATED FILE — DO NOT EDIT BY HAND.
// Source of truth: core/bridge/fp-shim.js
// Regenerate:      node scripts/gen-bridge-shim.mjs
//
// The renderer API surface, the transport abstraction, the event slots, the
// window-drag shim and the console hooks all live in the .js file so every host
// (Apple WebKit, the C++ devhost/Chromium path, future Win32/Android) consumes
// exactly one copy. This Swift constant only carries the same bytes into
// WKUserScript; `enum BridgeScript` is the symbol the macOS/iOS entry points
// already use, so wiring this file into the build is enough.

enum BridgeScript {
    static let source = #"""
/* FreePlayer — injected renderer bridge shim.
 *
 * This file is the SINGLE source of truth for the `window.freeplayer` API
 * surface, its promise bookkeeping, the native -> renderer event slots, the
 * window-drag shim and the console hooks. Every host consumes it; nothing
 * host-specific may live outside this file:
 *
 *   Apple (WebKit)     embedded as a Swift raw string by
 *                      scripts/gen-bridge-shim.mjs ->
 *                      shell/Sources/Bridge/BridgeShim.swift (enum BridgeScript)
 *   C++ devhost        read at process start (`fp_devhost --shim PATH`) and
 *                      injected inline with a per-response CSP nonce
 *   future Win32       WebView2: `window.chrome.webview` transport below
 *   future Android     `window.__FPAndroid` bridge transport below
 *
 * TRANSPORT MATRIX — picked once at init by feature detection, first match wins:
 *
 *   webkit   window.webkit.messageHandlers.freeplayer.postMessage({id,method,args})
 *            replies arrive on window.freeplayer._resolve(id, result) /
 *            window.freeplayer._reject(id, error) from native evaluateJavaScript.
 *
 *   http     window.__FP_HTTP_BRIDGE is the same-origin URL of the bridge
 *            endpoint (the devhost). `fetch(url, {method:'POST',
 *            body: JSON.stringify({method, args})})`; the reply is
 *            `{json: <value>}` on success or `{error: "<message>"}` on failure.
 *
 *   chrome   window.chrome.webview.postMessage({id,method,args}); the host
 *            answers with a `message` event carrying {id, json, error}.
 *
 *   android  window.__FPAndroid.postMessage(JSON.stringify({id,method,args}));
 *            the host calls the global __fpResolve(id, json, error).
 *
 * HOST CONFIG PRELUDE — a host may define window.__FP_SHELL before this script:
 *
 *   window.__FP_SHELL = { platformId, capabilities, mediaBase }
 *
 * The shim NEVER writes __FP_SHELL (the host owns it; the devhost sets
 * platformId 'devhost' and its media URL prefix in its own prelude).
 *
 * The wrappers keep the argument-wrapping convention src/core/client.js relies
 * on: single-value wrappers wrap ({isPlaying}, {dark}) and multi-value wrappers
 * build their object, so call sites always pass primitives. The callback
 * registration wrappers (`onMediaKey`, `onPlaybackControl`, `onEqChange`) only
 * assign their documented window slot and return nothing.
 *
 * Delivery format: a plain classic-script IIFE (no imports, no bundler, ES5
 * syntax; Promise/Map/fetch are runtime APIs supplied by the hosts). The page
 * CSP has no 'unsafe-inline', so the devhost adds a per-response nonce to
 * script-src, while the Apple hosts inject the same text as a WKUserScript.
 */
(function () {
  'use strict';

  var W = window;

  // ── transport selection ────────────────────────────────────────────────────

  function webkitHandler() {
    try {
      var handlers = W.webkit && W.webkit.messageHandlers;
      var handler = handlers && handlers.freeplayer;
      return handler && typeof handler.postMessage === 'function' ? handler : null;
    } catch (e) {
      return null;
    }
  }

  function makeWebkitTransport(handler) {
    return {
      name: 'webkit',
      // Native replies are addressed by id and arrive through _resolve/_reject,
      // so the per-call callback is unused here.
      send: function (message) {
        handler.postMessage(message);
      },
    };
  }

  function makeHttpTransport(base) {
    return {
      name: 'http',
      send: function (message, onReply) {
        fetch(base, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: message.method, args: message.args }),
        }).then(function (response) {
          return response.json();
        }).then(function (reply) {
          if (onReply) onReply(reply);
        }).catch(function (err) {
          if (onReply) onReply({ error: String((err && err.message) || err) });
        });
      },
    };
  }

  function makeChromeTransport(webview) {
    return {
      name: 'chrome',
      send: function (message) {
        webview.postMessage(message);
      },
    };
  }

  function makeAndroidTransport(android) {
    return {
      name: 'android',
      send: function (message) {
        android.postMessage(JSON.stringify(message));
      },
    };
  }

  function detectTransport() {
    var handler = webkitHandler();
    if (handler) return makeWebkitTransport(handler);
    if (typeof W.__FP_HTTP_BRIDGE === 'string' && W.__FP_HTTP_BRIDGE) {
      return makeHttpTransport(W.__FP_HTTP_BRIDGE);
    }
    if (W.chrome && W.chrome.webview &&
        typeof W.chrome.webview.postMessage === 'function') {
      return makeChromeTransport(W.chrome.webview);
    }
    if (W.__FPAndroid && typeof W.__FPAndroid.postMessage === 'function') {
      return makeAndroidTransport(W.__FPAndroid);
    }
    return null;
  }

  var transport = detectTransport();

  // ── promise bookkeeping ───────────────────────────────────────────────────

  var pending = {};
  var seq = 0;

  function settleFromReply(id, reply) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    if (reply && reply.error !== undefined && reply.error !== null) {
      entry.reject(new Error(String(reply.error)));
    } else {
      entry.resolve(reply ? reply.json : null);
    }
  }

  function resolveId(id, result) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    entry.resolve(result);
  }

  function rejectId(id, err) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    entry.reject(new Error(String(err)));
  }

  function invoke(method, args) {
    return new Promise(function (resolve, reject) {
      if (!transport) {
        reject(new Error(
          'native bridge unavailable: cannot call ' + method +
          ' (no host transport was detected: webkit/chrome/android message ' +
          'handler or window.__FP_HTTP_BRIDGE is missing)'));
        return;
      }
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      try {
        transport.send({ id: id, method: method, args: args },
          function (reply) { settleFromReply(id, reply); });
      } catch (err) {
        delete pending[id];
        reject(new Error(String((err && err.message) || err)));
      }
    });
  }

  /** Fire-and-forget message (drag/console/ready): no promise is settled. */
  function sendRaw(method, args) {
    if (!transport) return;
    try {
      transport.send({ id: 0, method: method, args: args });
    } catch (e) {
      /* the host went away — a dropped notification is not a renderer error */
    }
  }

  // ── public API surface ────────────────────────────────────────────────────

  var api = {
    // Import (M3: scan pipeline)
    importDialog: function () { return api._invoke('importDialog'); },
    scanDirectory: function (dirPath) { return api._invoke('scanDirectory', dirPath); },
    importFiles: function (data) { return api._invoke('importFiles', data); },
    // Tracks
    getTracks: function (params) { return api._invoke('getTracks', params); },
    getTrack: function (id) { return api._invoke('getTrack', id); },
    updateTrack: function (data) { return api._invoke('updateTrack', data); },
    deleteTrack: function (id) { return api._invoke('deleteTrack', id); },
    getTrackCount: function () { return api._invoke('getTrackCount'); },
    getTotalDuration: function () { return api._invoke('getTotalDuration'); },
    // Network (native stack: no CORS, stable on unreliable links)
    httpGetJson: function (url) { return api._invoke('httpGetJson', url); },
    httpGetBase64: function (url) { return api._invoke('httpGetBase64', url); },
    // Playback history
    playStart: function (trackId) { return api._invoke('playStart', trackId); },
    playEnd: function (data) { return api._invoke('playEnd', data); },
    // History & Stats
    getPlayHistory: function (limit) { return api._invoke('getPlayHistory', limit); },
    getStats: function (metric) { return api._invoke('getStats', metric); },
    queryStats: function (params) { return api._invoke('queryStats', params); },
    // Dynamic volume: per-track loudness measurement (native decoding)
    loudnessStatus: function () { return api._invoke('loudnessStatus'); },
    analyzeLoudness: function (options) { return api._invoke('analyzeLoudness', options); },
    // Cover art
    getCover: function (coverPath) { return api._invoke('getCover', coverPath); },
    // Settings
    getSetting: function (key) { return api._invoke('getSetting', key); },
    setSetting: function (data) { return api._invoke('setSetting', data); },
    getPlatform: function () { return api._invoke('getPlatform'); },
    isSetup: function () { return api._invoke('isSetup'); },
    selectLibraryDir: function () { return api._invoke('selectLibraryDir'); },
    resetDatabase: function () { return api._invoke('resetDatabase'); },
    // Playlists
    createPlaylist: function (data) { return api._invoke('createPlaylist', data); },
    getPlaylists: function () { return api._invoke('getPlaylists'); },
    addToPlaylist: function (data) { return api._invoke('addToPlaylist', data); },
    addTracksToPlaylist: function (data) { return api._invoke('addTracksToPlaylist', data); },
    setPlaylistTracks: function (data) { return api._invoke('setPlaylistTracks', data); },
    getPlaylistTracks: function (playlistId) { return api._invoke('getPlaylistTracks', playlistId); },
    removeFromPlaylist: function (data) { return api._invoke('removeFromPlaylist', data); },
    deletePlaylist: function (playlistId) { return api._invoke('deletePlaylist', playlistId); },
    renamePlaylist: function (data) { return api._invoke('renamePlaylist', data); },
    // LRC Lyrics
    getLrc: function (trackId) { return api._invoke('getLrc', trackId); },
    setLrc: function (data) { return api._invoke('setLrc', data); },
    uploadLrc: function (trackId) { return api._invoke('uploadLrc', trackId); },
    removeLrc: function (trackId) { return api._invoke('removeLrc', trackId); },
    saveLrcContent: function (trackId, content) { return api._invoke('saveLrcContent', trackId, content); },
    saveCover: function (trackId, base64) { return api._invoke('saveCover', trackId, base64); },
    // Re-apply the audio file's own tags/artwork/lyrics as the baseline
    resetTrackFromFile: function (trackId) { return api._invoke('resetTrackFromFile', trackId); },
    // Media keys / tray (M5)
    onMediaKey: function (callback) { W.__freeplayerMediaKeyHandler = callback; },
    sendPlaybackState: function (isPlaying) { return api._invoke('sendPlaybackState', { isPlaying: isPlaying }); },
    onPlaybackControl: function (callback) { W.__freeplayerPlaybackHandler = callback; },
    // Login item (M5)
    getLoginItemSettings: function () { return api._invoke('getLoginItemSettings'); },
    setLoginItemSettings: function (data) { return api._invoke('setLoginItemSettings', data); },
    // Equalizer (10-band)
    openEq: function () { return api._invoke('openEqWindow'); },
    getEqState: function () { return api._invoke('getEqState'); },
    setEq: function (data) { return api._invoke('setEq', data); },
    onEqChange: function (callback) { W.__freeplayerEqHandler = callback; },
    // Appearance (window chrome shade)
    setAppearance: function (dark) { return api._invoke('setAppearance', { dark: dark }); },
    // Persistent diagnostics (fixed path returned by native host)
    setDiagnosticsEnabled: function (enabled) { return api._invoke('setDiagnosticsEnabled', !!enabled); },
    getDiagnosticsPath: function () { return api._invoke('getDiagnosticsPath'); },
    clearDiagnostics: function () { return api._invoke('clearDiagnostics'); },
    logDiagnostic: function (pluginId, level, message) { return api._invoke('logDiagnostic', { pluginId: pluginId, level: level, message: message }); },
    // First-run onboarding
    finishOnboarding: function () { return api._invoke('finishOnboarding'); },
    // Plugins
    listPlugins: function () { return api._invoke('listPlugins'); },
    readPluginFile: function (id, rel) { return api._invoke('readPluginFile', id, rel); },
    openPluginsDir: function () { return api._invoke('openPluginsDir'); },
    uninstallPlugin: function (id) { return api._invoke('uninstallPlugin', id); },
  };

  api._invoke = function (method) {
    return invoke(method, Array.prototype.slice.call(arguments, 1));
  };

  W.freeplayer = api;

  // Native -> renderer reply channel (webkit + chrome + android hosts).
  api._resolve = function (id, result) { resolveId(id, result); };
  api._reject = function (id, err) { rejectId(id, err); };
  // Android hosts call a plain global instead of reaching into the api object.
  W.__fpResolve = function (id, json, error) {
    if (error !== undefined && error !== null) {
      rejectId(id, error);
      return;
    }
    if (typeof json === 'string') {
      try {
        resolveId(id, JSON.parse(json));
        return;
      } catch (e) {
        /* not JSON: hand the raw text through, like a string reply */
      }
    }
    resolveId(id, json);
  };

  // Chrome/WebView2 hosts answer over the same window's message channel.
  if (transport && transport.name === 'chrome') {
    W.chrome.webview.addEventListener('message', function (event) {
      var data = event && event.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch (e) {
          return;
        }
      }
      if (!data || typeof data.id !== 'number') return;
      if (data.error !== undefined && data.error !== null) {
        rejectId(data.id, data.error);
      } else {
        resolveId(data.id, data.json);
      }
    });
  }

  // ── renderer event slots (native -> JS push channels) ─────────────────────

  // Tray menu -> playback control channel
  api._pushControl = function (action) {
    if (W.__freeplayerPlaybackHandler) {
      try { W.__freeplayerPlaybackHandler({ action: action }); } catch (e) {}
    }
  };
  // System media keys -> media key channel
  api._pushMediaKey = function (action) {
    if (W.__freeplayerMediaKeyHandler) {
      try { W.__freeplayerMediaKeyHandler(action); } catch (e) {}
    }
  };
  // Equalizer state -> EQ handler channel
  api._pushEq = function (state) {
    if (W.__freeplayerEqHandler) {
      try { W.__freeplayerEqHandler(state); } catch (e) {}
    }
  };

  // ── Window drag shim ──────────────────────────────────────────────────────
  // WKWebView strips -webkit-app-region (Chromium-only), so map the app's
  // known regions directly. Keep in sync with App.css -webkit-app-region rules.
  // Only the WebKit host needs it: Chromium-based hosts get real app regions
  // (and a prevented mousedown there would fight the page), so this stays off
  // for every other transport.
  var DRAG_SEL = '.top-bar, .sidebar, .sidebar-header, .sidebar-logo';
  var NO_DRAG_SEL = '.top-bar-right, .sidebar-nav, .sidebar-footer, .nav-item,' +
    ' button, input, textarea, select, a, [contenteditable]';

  if (transport && transport.name === 'webkit') {
    document.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (!t.closest) return;
      if (t.closest(NO_DRAG_SEL)) return;
      if (!t.closest(DRAG_SEL)) return;
      try {
        sendRaw('__dragStart', [e.screenX, e.screenY]);
        e.preventDefault();
      } catch (err) {}
    });
  }

  // ── Console capture ───────────────────────────────────────────────────────
  // Only the WebKit host installs a console sink (`__console` is handled by the
  // WKUserContentController message handler). Other hosts either have their own
  // diagnostics (devhost pages are driven over CDP) or no console channel, so
  // the hooks stay dormant there.
  function consoleTarget() {
    return transport && transport.name === 'webkit' ? transport : null;
  }

  if (consoleTarget()) {
    ['log', 'warn', 'error', 'info'].forEach(function (lv) {
      var orig = console[lv];
      console[lv] = function () {
        var args = Array.prototype.slice.call(arguments);
        orig.apply(console, args);
        try {
          sendRaw('__console', [lv, args.map(function (x) {
            if (x instanceof Error) return (x.stack || x.message).slice(0, 1200);
            try { return JSON.stringify(x); } catch (e) { return String(x); }
          }).join(' ')]);
        } catch (e) {}
      };
    });
    W.addEventListener('error', function (e) {
      try {
        sendRaw('__console', ['error', 'window.onerror: ' + (e.message || '') +
          ' @ ' + (e.filename || '') + ':' + (e.lineno || '')]);
      } catch (err) {}
    });
    W.addEventListener('unhandledrejection', function (e) {
      try {
        var r = e.reason;
        var text = (r && (r.stack || r.message)) || String(r);
        sendRaw('__console', ['error', 'unhandledrejection: ' + String(text).slice(0, 1200)]);
      } catch (err) {}
    });
  }

  // ── boot handshake ────────────────────────────────────────────────────────
  // The Apple host waits for `__ready` to know the shim is installed; send it
  // once the document-start script has run.
  sendRaw('__ready', []);
})();
"""#
}
