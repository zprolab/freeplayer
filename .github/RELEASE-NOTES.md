# FreePlayer 2.0.0-alpha.3

## This is an alpha, not a production release

2.0 is the engine rewrite (portable C++ core + thin native hosts). The UI is
unchanged from alpha.2; this alpha finishes the web-layer architecture work
underneath it.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths). The upgrade is one-way:
1.x cannot open a v2 database. To roll back, restore the pre-upgrade databases
and the 1.x app.

## What changed in alpha.3

- **The web layer is now strictly TypeScript with no escape hatches.** Every
  explicit `any` is gone (516 → 0) and `no-explicit-any` is a lint error with a
  zero budget. The 52-test behaviour suite and the Vite/Vitest configs were
  migrated from JavaScript to TypeScript; `tsc --strict` covers both `web/` and
  `tests/`. The only JavaScript left is the browser-injected bridge shim
  (`core/bridge/fp-shim.js`) and tooling scripts.
- **Playback control lives in the typed backbone.** The 700-line UI-side
  playback engine is deleted. The shipping engine is
  `domain/playback/engine.ts`, driven by a `PlaybackController` that owns the
  player state store; queue navigation is `domain/playback/queue-store.ts`;
  media keys/tray control register through the controller; the visualiser, EQ
  and transport share one audio graph.
- **Stores own their data.** Settings (cached `SettingsStore`), playlists,
  library loading, import batching and stats all go through the typed domain
  stores. `Backbone.start()` is the startup load: settings/library/playlists/EQ
  load once, persisted volume and play mode apply, and the queue is seeded.
- **The UI shell is decomposed.** `App` 712→239 lines, `WaveformVisualizer`
  864→54 (drawing/animation split into focused modules), `PluginPage` 590→290
  (dialogs/list/detail/settings split out), `Settings` 583→181 (sections split
  out). No DOM, class-name or stylesheet changes.
- **Verification.** 601 behaviour tests, 141 backbone/domain tests, strict
  typecheck, lint (0 errors, 0 explicit `any`), `vite build`, and the headless
  Chrome smoke (real C++ core + audio) all pass. The smoke screenshot is
  pixel-identical to the previous build.

## Notes

- macOS build is ad-hoc signed (not notarized): first launch requires
  right-click → Open, or `xattr -d com.apple.quarantine <path>`.
- macOS 13+ / Apple Silicon; iPadOS 17+ / iOS 17+.
- iPad/iPhone `.ipa`s are unsigned Release arm64 device builds (no signing
  team): sideload with your own signing tool.
- Windows host is still not part of this alpha.
