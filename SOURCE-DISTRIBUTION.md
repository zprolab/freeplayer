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

- macOS 13 or newer, Apple Silicon (macOS host)
- Windows 10/11 with:
  - LLVM 23.1.6 (clang, lld/lld-link on PATH): the Windows host is built with
    the upstream clang driver by default. Releases are built with this exact
    version; `scripts/setup-llvm.ps1` installs it for CI.
  - Visual Studio 2022/2026 Build Tools with the C++ workload: clang targets the
    MSVC ABI, so the MSVC CRT, the Windows SDK headers/libraries and `rc.exe`
    are still required. `-Toolchain msvc` builds with cl.exe instead.
  - CMake and Ninja (amd64 builds amd64 and cross-builds ARM64)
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

## Build the Windows app

```powershell
pnpm install --frozen-lockfile
pnpm build                                   # web bundle -> dist/
pnpm run build:windows:amd64                 # clang: -> build/windows-amd64/FreePlayer.exe
pwsh scripts/build-windows.ps1 -Arch amd64 -Test -Package
pwsh scripts/build-windows.ps1 -Arch arm64 -SkipWeb -Package
pwsh scripts/build-msi.ps1 -Arch both        # needs WiX v5 (dotnet tool)
```

The default toolchain is the upstream clang driver (`clang
--target=x86_64-pc-windows-msvc` + lld) linked against the MSVC CRT; pass
`-Toolchain msvc` to build with cl.exe instead. The script fetches the SQLite
amalgamation and the WebView2 SDK through CMake
(`-DFP_SQLITE_DIR` / `-DFP_WEBVIEW2_DIR` for fully offline builds),
runs the portable core tests and the host `--self-test`, and writes
`build/release/FreePlayer-<version>-win-<arch>-<timestamp>.zip`.
`-Package` enables link-time optimisation (pass `-NoLto` to disable it).
The per-user MSI installers are built from the same build directories by
`scripts/build-msi.ps1` (WiX v5); they do not bundle the WebView2 Runtime — the
app asks before opening Microsoft's online bootstrapper if it is missing.
`-Arch arm64` cross-compiles the ARM64 build on the same amd64 machine (running it
requires Windows on ARM).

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
- The host links only against OS frameworks and SQLite (public domain). macOS
  and iOS use the system SQLite; the Windows build compiles the public-domain
  SQLite amalgamation (https://sqlite.org) and statically links the Microsoft
  WebView2 SDK loader (Microsoft.Web.WebView2 NuGet package, BSD 3-Clause; its
  licence and third-party notices are reproduced in
  `THIRD-PARTY-NOTICES.txt`. The WebView2 Runtime itself is an OS component). No
  other third-party C/C++ library is vendored, so there is no separate native
  source archive to obtain.
- Build-only tooling (Vite, Terser, Lightning CSS, ESLint, Vitest, XcodeGen,
  @resvg/resvg-js) is not part of the shipped program.

## If the source cannot be obtained

If you received a FreePlayer binary and the locations above are not reachable,
open an issue at <https://github.com/zprolab/FreePlayer/issues> describing the
version string shown by the app; the corresponding source for that build will be
provided.

## Distribution notes

- The macOS app is distributed ad-hoc signed (not notarized), as a `.zip`/`.dmg`.
- Windows builds are distributed as `FreePlayer-<version>-win-<arch>-<timestamp>.zip`
  (amd64 and ARM64) containing `FreePlayer.exe`, the `web/` bundle and the license
  files. The Microsoft Edge WebView2 Runtime must be present (Windows 11 ships
  it; on Windows 10 install it from Microsoft). The ARM64 zip runs only on
  Windows on ARM.
- The iOS `.ipa` files are unsigned device builds for sideloading; FreePlayer is
  **not** distributed through the App Store (GPLv3 and the App Store terms are
  not compatible).
- The app bundle ships `LICENSE`, `THIRD-PARTY-NOTICES.txt` and this file in
  `Contents/Resources/` (macOS) or the bundle resources (iOS). The same texts are
  also viewable in the app (Settings → About → License / Third-Party Notices, and
  the first-run license step).

## Runtime notes

The diagnostics log, when enabled, is written to
`~/Library/Application Support/FreePlayer/diagnostics/freeplayer-diagnostics.log`
on macOS and `%LOCALAPPDATA%\FreePlayer\diagnostics\` on Windows. The in-app
diagnostics panel shows the absolute path and offers a copy action.
