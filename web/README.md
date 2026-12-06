# `web/` — the FreePlayer web layer (TypeScript)

This is the shipping web UI. `pnpm build` builds it into `dist/`, and the
macOS / iOS / devhost shells load that bundle against the same native core and
the same injected `window.freeplayer` bridge contract as before.

The tree began as a clean-room rewrite and then absorbed the legacy UI **1:1**:
the DOM, class names and stylesheets are the accumulated design, intentionally
unchanged. What changed underneath is the language and the seams: all
application code is TypeScript (`tsc --strict`, no `.js`/`.jsx` under
`web/`), the bridge has one typed owner, and the pure playback/domain logic
has a typed backbone with its own tests.

## Layout

```
App.tsx main.tsx     app entry + orchestration
shell/               React shell: AppStates, MainContent, PlayerProvider, ErrorBoundary
features/            user-facing slices (playback UI, library, lyrics, metadata,
                     playlists, preferences, plugins page, onboarding)
core/                data seam used by the UI: typed bridge facade (client.ts),
                     settings keys/defaults + plugin-settings codec, onboarding steps
bridge/ contract/    typed C-ABI client (timeouts/errors/push events/FakeBridge) and
                     the 60-method contract + runtime guards (parity-tested vs fp-shim.js)
domain/ app/         typed backbone: playback engine/controller/queue, EQ/loudness,
                     library/playlists/settings/import/stats stores, Backbone facade
ui/                  design-system components, shell icons, tokens
plugins/             plugin runtime (manifest/permissions/registry/loader/sandbox/api),
                     built-in plugins, metadata registry
utils/ shared/       pure helpers (formatting, waveform/spectrogram, etc.)
styles/              design tokens + stylesheets (byte-for-byte from the legacy UI)
```

Dependency direction: `features/shell → core/domain → bridge/contract → shared`.
Only `core/client.ts` (and the typed `bridge/` client it wraps) touches
`window.freeplayer`; only `bridge/` owns transport timeouts and error
normalisation.

## Status

- [x] Legacy `src/` deleted; every UI module migrated to `.ts`/`.tsx` in place.
- [x] `bridge/` + `contract/`: typed client, runtime guards, 60-method parity
      test against `core/bridge/fp-shim.js`.
- [x] `domain/`: typed playback graph/engine/controller, queue math, EQ,
      loudness math, and library/playlists/settings/import/stats stores with
      unit tests (`pnpm test:web`).
- [x] Legacy UI copied/ported 1:1; DOM structure, class names and CSS unchanged.
      Verified by the headless smoke screenshot being byte-identical to the
      pre-migration build.
- [x] Backbone seams already wired into the shipping UI: the typed bridge
      (every RPC), queue/loudness/EQ math, settings keys/defaults, media URL
      construction and the audio graph (the UI `AudioEngine` is now an adapter
      over `domain/playback/graph.ts`). The UI keeps its 1:1 DOM.
- [x] Native push ownership: the Backbone PlaybackController registers media
      keys and tray playback control; UI navigation is supplied until the
      backbone stores take over. App/usePlayback no longer register duplicates.
- [x] The Backbone facade is the production transport: `app/instance.ts` creates the
      process-lifetime `Backbone` (shared engine + QueueStore), `usePlayback`
      commands go through its `PlaybackController`, and `PlayerProvider` derives
      the transport view from `Backbone.player` (the reducer is UI-only).
- [x] Playback queue: navigation (next/prev/shuffle/repeat) is the backbone
      `domain/playback/queue-store.ts`; `usePlayback` mirrors its snapshot into
      the UI reducer instead of computing indices itself.
- [x] Playback transport: the legacy 700-line UI engine is gone. The UI drives
      `domain/playback/engine.ts` through `app/playback-engine.ts`, shares one
      audio graph with the visualiser/EQ seam, and the behaviour suite now
      exercises that production path.
- [ ] Remaining backbone wiring (next phase, no UI change): library/playlist/
      import/stats stores are still driven by the UI-side hooks;
      `domain/*/store.ts` is in place and tested. Then split the god modules
      (App/WaveformVisualizer/PluginPage/Settings).

## Verification

```bash
pnpm typecheck:web   # strict TS over web/
pnpm test             # behaviour suite (601 tests)
pnpm test:web        # backbone/domain tests
pnpm lint
pnpm build            # dist/
pnpm smoke:headless   # real core + Chrome, screenshots build/smoke-headless.png
```

The smoke image hash is the parity gate: the migrated UI produces the same
pixels as the pre-migration build (`14455632…d217235` for the standard fixture).
