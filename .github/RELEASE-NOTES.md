# FreePlayer 2.0.0-alpha.2

## This is an alpha, not a production release

2.0 is the engine rewrite (portable C++ core + thin native hosts), not a
feature drop. This alpha keeps the same UI, playlists, stats, plugins and
formats as `2.0.0-alpha.1`; the change is underneath.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths). The upgrade is one-way:
1.x cannot open a v2 database. To roll back, restore the pre-upgrade databases
and the 1.x app.

## What changed in alpha.2

- **The web layer is fully TypeScript.** The legacy `src/` tree is gone and the
  migrated tree (`src-next/`) is the shipping UI: every application module is
  `.ts`/`.tsx`, `tsc --strict` passes, and `allowJs` is disabled.
- **The UI is intentionally unchanged.** The DOM, class names and stylesheets
  are the accumulated design, copied byte-for-byte. The headless smoke
  screenshot is pixel-identical to the pre-migration build.
- **One typed bridge.** Every renderer call goes through the typed
  `BridgeClient` (`src-next/bridge`) with the 60-method contract and runtime
  guards, parity-tested against `core/bridge/fp-shim.js`.
- **Typed backbone seams are live:** queue/loudness/EQ maths, settings
  keys/defaults, media URL construction and the Web Audio graph now come from
  `src-next/domain` instead of duplicate UI copies.
- **Verification:** 610 web behaviour tests, 136 backbone tests, the C++ unit
  suite, `tsc --strict`, lint, `vite build` and the headless Chrome smoke
  (real core + real audio) all run in CI.

## Notes

- macOS build is ad-hoc signed (not notarized): first launch requires
  right-click → Open, or `xattr -d com.apple.quarantine <path>`.
- macOS 13+ / Apple Silicon; iPadOS 17+ / iOS 17+.
- iPad/iPhone `.ipa`s are unsigned Release arm64 device builds (no signing
  team): sideload with your own signing tool.
- Windows host is still not part of this alpha.
