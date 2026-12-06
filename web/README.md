# `web/` — the FreePlayer web layer (TypeScript)

This is the shipping web UI. `pnpm build` builds it into `dist/`, and the
macOS / iOS / devhost shells load that bundle against the same native core and
the same injected `window.freeplayer` bridge contract as before.

The tree began as a clean-room rewrite and then absorbed the legacy UI **1:1**:
the DOM, class names and stylesheets are the accumulated design, intentionally
unchanged. What changed underneath is the language and the seams: all
application code is TypeScript (`tsc --strict`, no `.js`/`.jsx` under `web/`
and no explicit `any`), the bridge has one typed owner, and the playback,
stores and app bootstrap run through the typed backbone.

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
domain/ app/         typed backbone: player store/controller, playback engine/queue,
                     EQ/loudness, library/playlists/settings/import/stats stores;
                     app/ = composition root (Backbone facade, process singleton,
                     playback engine + queue wiring)
ui/                  design-system components, shell icons, tokens
plugins/             plugin runtime (manifest/permissions/registry/loader/sandbox/api),
                     built-in plugins, metadata registry
utils/ shared/       pure helpers (formatting, waveform/spectrogram, etc.)
styles/              design tokens + stylesheets (byte-for-byte from the legacy UI)
```

Dependency direction: `features/shell → app/backbone (domain stores + playback)
→ bridge/contract → shared`; `core/client.ts` is the remaining compatibility
seam for a few edge calls and owns the shared settings cache. Only that seam
(and the `bridge/` client it wraps) touches `window.freeplayer`.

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
- [x] Contract single source: `contract.manifest.json` generates the Tier-A
      result types and runtime validators; `pnpm lint` runs `--check` so generated
      code cannot drift, and the headless smoke validates the real core's replies
      against the same manifest (`pnpm contract:verify`); the FakeBridge test
      host validates every manifest-covered reply through the generated
      validators, so a fake cannot invent a shape.
- [x] Gate scripts: `check-architecture.mjs` enforces layer direction and a
      ratcheted `core/client` seam budget; `check-assertions.mjs` rejects new
      `as unknown as` escapes.
- [x] Stores control transfer: settings go through `SettingsStore` (per-key
      cache, raw-value writes preserved); playlists use `PlaylistStore`;
      library loads through `LibraryStore` with the host query params; import
      and stats use `ImportService`/`StatsService`.
- [x] `Backbone.start()` is the startup load: settings/library/playlists/EQ
      load once, persisted volume/play mode apply, the queue seeds, and the
      reducer mirrors the snapshot.
- [x] Reducer is UI-only: dead transport actions removed; `PlayerProvider`
      derives transport from `Backbone.player` and errors clear via the
      controller.
- [x] God modules split: App 712→239, WaveformVisualizer 864→54 (+ focused
      `ui/waveform/*`), PluginPage 590→290 (+ per-dialog/card components),
      Settings 583→181 (+ `ui/settings/*` sections).

## Verification

```bash
pnpm typecheck        # strict TS over web/ AND tests/
pnpm test             # behaviour suite (601 tests, TypeScript)
pnpm test:web         # backbone/domain tests (141)
pnpm lint             # eslint + oxlint (no explicit any) + zero-any budget
pnpm build            # dist/
pnpm smoke:headless   # real core + Chrome, screenshot build/smoke-headless.png
```

The smoke screenshot is the parity gate: layout/colour are unchanged from the
pre-migration build. The only pixel delta observed since is the date text the
page renders (system date), not styling or structure.
