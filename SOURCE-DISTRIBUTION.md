# FreePlayer — Corresponding Source

FreePlayer is free software under the **GNU General Public License, version 3 or
later** (GPL-3.0-or-later). See `LICENSE` for the full text.

This file explains where the Corresponding Source for a distributed binary can
be obtained, and how to rebuild it — the offer required by GPLv3 §6.

## Where the source is

The Corresponding Source is this repository:

- Repository: <https://github.com/zprolab/FreePlayer>
- Releases are tagged; the source for a release is the tree at its tag:
  <https://github.com/zprolab/FreePlayer/tree/vX.Y.Z>
- GitHub also publishes a source archive per tag:
  <https://github.com/zprolab/FreePlayer/archive/refs/tags/vX.Y.Z.tar.gz>

The binary's version string identifies the commit it was built from: tagged
releases carry `<version>` (e.g. `2.0.0-alpha.1`), development builds append the short
commit hash (e.g. `2.0.0-alpha.1-59afbdf`). The macOS About panel and the iOS bundle show
the same string. The source tree at that tag/commit, plus the dependency
lockfile, is the complete source used to build the shipped binary.

## Build requirements

- macOS 13 or newer, Apple Silicon
- Xcode Command Line Tools (Swift, Clang, CMake, Ninja); XcodeGen for iOS builds
- Node.js 20 or newer and pnpm 11

## Build the macOS app

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run build        # web bundle -> dist/
pnpm run bundle       # -> build/macos/FreePlayer.app
```

`pnpm run install:app` additionally copies the bundle to `/Applications`.

## Build the iPad / iPhone apps

```sh
brew install xcodegen
pnpm build:ipad:device     # unsigned Release device build
pnpm build:iphone:device
# signed/ipa variants: pnpm build:ipad:ipa / build:iphone:ipa,
# or see scripts/build-ios.sh for the full flag set
```

## Dependencies

- JavaScript dependencies are pinned in `pnpm-lock.yaml`, including integrity
  hashes, and are fetched from the public npm registry. The three MIT-licensed
  libraries that are bundled into the web assets are credited in
  `THIRD-PARTY-NOTICES.txt`; the React/React DOM/Scheduler source is available
  from the npm registry and from <https://github.com/facebook/react>.
- The host links only against Apple SDK frameworks and the system
  SQLite (public domain). No third-party C/C++ library is vendored, so there is
  no separate native source archive to obtain.
- Build-only tooling (Vite, Terser, Lightning CSS, ESLint, Vitest, XcodeGen,
  @resvg/resvg-js) is not part of the shipped program.

## If the source cannot be obtained

If you received a FreePlayer binary and the locations above are not reachable,
open an issue at <https://github.com/zprolab/FreePlayer/issues> describing the
version string shown by the app; the corresponding source for that build will be
provided.

## Distribution notes

- The macOS app is distributed ad-hoc signed (not notarized), as a `.zip`/`.dmg`.
- The iOS `.ipa` files are unsigned device builds for sideloading; FreePlayer is
  **not** distributed through the App Store (GPLv3 and the App Store terms are
  not compatible).
- The app bundle ships `LICENSE`, `THIRD-PARTY-NOTICES.txt` and this file in
  `Contents/Resources/` (macOS) or the bundle resources (iOS). The same texts are
  also viewable in the app (Settings → About → License / Third-Party Notices, and
  the first-run license step).

## Runtime notes

The diagnostics log, when enabled, is written to
`~/Library/Application Support/FreePlayer/diagnostics/freeplayer-diagnostics.log`.
The in-app diagnostics panel shows the absolute path and offers a copy action.
