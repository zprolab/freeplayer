# `src-next/` — clean-room web layer

This tree is the from-scratch web layer for FreePlayer 2.x. It is **not wired
into the shipping build yet**: `pnpm build` still builds the legacy `src/` app,
and `pnpm build:next` builds this tree into `dist-next/`. Both use the same
native core and the same `window.freeplayer` bridge contract, so they can run
side by side against the same devhost/core for parity checks.

> 净室规则：不复制 `src/` 的组件/状态/样式；只复用**协议与行为事实**
> （60 个桥方法、事件通道、领域规则、以及旧测试里被验证过的行为）。
> 纯逻辑（播放图、LRC、统计、格式化）在 Phase 2+ 以带类型和测试的方式"移植"，
> 不重新发明。

## Why a new tree instead of a refactor

The legacy web layer accumulated the failure modes the 2026-12-05 review
measured: no types, three sources of truth for playback (native, audio element,
React state), 58 effects orchestrating async work, silent catches, no DOM
tests. The rewrite targets exactly those layers; the C++ core, Swift hosts and
the bridge ABI stay untouched.

## Layout (enforced by review, later by eslint boundaries)

```
src-next/
  app/         bootstrap, root shell, ErrorBoundary (composition only)
  shared/      pure helpers (time/format/result), no React, no bridge
  contract/    method list + argument/result types + runtime guards
  bridge/      the only owner of window.freeplayer (client, events, fake)
  domain/      pure state/logic (player now; library/playlists/settings next)
  ui/          design-system components (Phase 2)
  features/    user-facing feature slices, each with an index.ts public API
  styles/      tokens + global css
tests live next to the code as *.test.ts(x)
```

Dependency direction: `app → features → domain → bridge/contract → shared`.
Nothing outside `bridge/` may reference `window.freeplayer`; nothing in
`domain/` may import React.

## Current status (Phase 2 — shell, library, now playing, settings)

- [x] TypeScript strict + Vite + Vitest (jsdom) toolchain, separate configs.
- [x] `contract/`: 57 RPC methods typed, runtime guards, parity test against
      `core/bridge/fp-shim.js` (fails on drift).
- [x] `bridge/`: typed client with timeouts/error normalisation, push-channel
      adapters, in-memory `FakeBridge`.
- [x] `domain/player`: pure state machine + store + selectors, with the
      "publish attempted track, keep it on failure, ignore stale media events"
      invariants that caused the legacy bugs.
- [x] `app/`: boot via `getPlatform/isSetup/getTracks/getPlaylists`; the shell is
      now a working player (library list, transport, seek, volume, error banner).
- [x] Phase 1: playback engine port + native event wiring:
      - `domain/playback/graph.ts` — typed Web Audio graph (EQ → analyser → gain),
        volume authority, resume retries, pending state before connect.
      - `domain/playback/engine.ts` — element + graph + media events + play
        sessions + output watchdog/pipeline rebuild; `mediaSrcFor()` handles both
        `media://` and devhost HTTP bases.
      - `domain/playback/controller.ts` — engine events → player store, media
        keys/tray commands → commands, Now Playing reporting, failed-start keeps
        the attempted track.
      - `domain/playback/{loudness,eq,queue}.ts` — typed ports of ReplayGain /
        dynamic volume maths, EQ presets/curve, and queue navigation.
      - `scripts/smoke-next.mjs` — headless E2E against the real core: import →
        play → position advances → media-key pause/resume → seek → volume →
        no exceptions.
- [x] Phase 2: app shell (sidebar + persistent player bar + responsive/mobile
      layout with iOS safe areas), Library (search, column sort, windowed
      virtual list; 50k-row friendly), Now Playing (large cover, metadata),
      Settings (dynamic volume + target, diagnostics toggle/path/clear, plugin
      dir, about). New pure modules/tests: `shared/virtual.ts`,
      `features/library/model.ts`, `features/cover/loader.ts`,
      `features/settings/model.ts` (115 tests total).
- [ ] Phase 3: playlists, lyrics, metadata/cover fetching, stats, plugins, EQ.
- [ ] Phase 4: parity checklist, a11y audit, perf budget, switch `dist`, delete
      legacy `src/`.

## Commands

```bash
pnpm typecheck:next   # tsc -p src-next/tsconfig.json
pnpm test:next        # vitest, jsdom, src-next/**/*.test.*
pnpm build:next       # → dist-next/
pnpm smoke:next       # headless E2E: real core + dist-next + Chrome
pnpm dev:next         # vite dev server on :5174 (bridge absent → shell shows an error)

# Run the real thing against the core:
cmake --build build/core --target fp_devhost
./build/core/fp_devhost --dist dist-next --db /tmp/fp-next.db --library /tmp/fp-next-lib --port 8099
# then open http://127.0.0.1:8099/?token=…
```

`pnpm dev:next` without a host is useful for styles/UI; bridge calls fail loudly
by design.

## Conventions

- **Types at the boundary, guards at runtime.** Native is untrusted JSON: every
  payload used by state goes through `contract/guards.ts`.
- **One truth.** The core/engine owns playback facts; UI state is derived from
  events. A failed start keeps the attempted track (regression-tested).
- **No silent failure.** Bridge errors are typed (`BridgeUnavailableError`,
  `BridgeTimeoutError`, `BridgeCallError`); empty `catch` is forbidden.
- **Every state transition is tested.** `domain/*` has no React and no timers.
- `prefers-reduced-motion` and keyboard/focus behaviour are part of the design
  system from the first component, not a later pass.

## Parity checklist (filled as features land)

| Flow | Legacy behaviour | New status |
|---|---|---|
| Boot → setup/first run | isSetup + settings | typed, shell wired |
| Library list/search/sort | all tracks over bridge | pending (paged/virtualised) |
| Play / pause / seek / next / prev | engine + native events | state machine done, engine pending |
| Cover / lyrics | media:// + getLrc | pending |
| Playlists CRUD | bridge calls | pending |
| Import (dialog/scan/import) | batching, 1000-file cap | pending |
| Plugins (sandbox/permissions) | worker + permissions | pending |
| Settings / EQ / stats / tray | bridge + push events | pending |
| iOS/Android safe areas + touch | CSS env() + hit targets | pending |

## Bug audit (fill before/while rewriting)

Reproduce each "mysterious bug" against `dist-next` + devhost and classify:
`web-next`, `legacy-web`, `bridge`, `core`, `host`. Template:

| # | Symptom | Repro steps | Layer | Root cause | Fixed in |
|---|---|---|---|---|---|
| 1 | | | | | |
