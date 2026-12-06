# FreePlayer 2.0.0-alpha.4

## This is an alpha, not a production release

2.0 is the engine rewrite (portable C++ core + thin native hosts). The UI is
unchanged from alpha.3; alpha.4 finishes the web-layer architecture refactor
that started after the 2026-12-06 code review.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths). The upgrade is one-way:
1.x cannot open a v2 database. alpha.3 and alpha.4 share schema v2, so
upgrading from alpha.3 does not migrate the database again.

## What changed in alpha.4

This release implements the 2026-12-06 review (11 P1 findings) and its target
architecture (PR-1…PR-5).

- **Contract single source.** `web/contract/contract.manifest.json` generates
  the Tier-A result types and runtime validators; `pnpm lint` fails if the
  generated files drift. `pnpm contract:verify` checks 17 methods against the
  REAL C++ core in the headless smoke, and the FakeBridge test host validates
  every covered reply through the same generated validators.
- **Three state owners.** A TransportStore now owns player + queue + play mode;
  `setMode` is the only writer (queue + persisted `play_mode`), so shuffle/
  repeat-one survive a restart. The library store keeps a by-id index, so the
  current track never degrades to a filtered search row. Session state is a
  separate store; the shell reducer owns no transport fields.
- **The compatibility seam is gone.** `web/core/client.ts` is deleted; its 26
  call sites moved to `web/platform/*` named ports. `as unknown as` is down
  from 15 to 0 and a gate rejects new ones. `MainContent` uses the real screen
  prop contracts (5 casts removed).
- **Errors are visible and lifecycle is symmetric.** Bridge failures are
  classified (`timeout/closed/denied/badShape/native`); a single ErrorBus feeds
  an ErrorSurface banner, and user-facing catches must report or be explicitly
  marked silent. Native push channels are a multicast hub; Backbone disposal
  releases its listeners.
- **Audio/import/metadata authority.** The AudioGraph is the only volume/mute
  executor (muted maps to gain 0; rebuilt elements are re-filled from state).
  Imports can be cancelled; each batch has a 60s timeout and one retry.
  Plugin metadata writes and the core `updateTrack` no longer overwrite
  `meta_source='user'` fields.
- **Gates.** 606 behaviour tests, 158 web/domain tests, 396 C++ tests, strict
  typecheck, lint (zero `any`, zero assertion escapes, architecture, error
  reporting, contract check), Vite build and the real-core Chrome smoke all
  pass. The smoke screenshot is pixel-identical to alpha.3.

## Known issues (non-blocking, tracked)

- Cover art can briefly show the previous track's artwork when the new fetch
  fails (no immediate clear).
- Statistics labels the chart "30 days" but renders 14 bars, and groups days in
  UTC while rendering local labels.
- Queue seeding after a fresh play can reshuffle instead of preserving the
  selected track's order in shuffle mode.
- Settings/NowPlaying still lack dedicated screen render tests (Library, Stats
  and the playback error banner have them).

## Notes

- macOS build is ad-hoc signed (not notarized): first launch requires
  right-click → Open, or `xattr -d com.apple.quarantine <path>`.
- macOS 13+ / Apple Silicon; iPadOS 17+ / iOS 17+.
- iPad/iPhone `.ipa`s are unsigned Release arm64 device builds (no signing
  team): sideload with your own signing tool.
- Windows host is still not part of this alpha.
