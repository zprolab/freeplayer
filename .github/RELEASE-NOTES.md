# FreePlayer 2.0.0-alpha.6

## This is an alpha, not a production release

2.0 is the engine rewrite (portable C++ core + thin native hosts). alpha.6 has
no user-visible behaviour change: it changes how the Windows binaries are
built and how a release is produced.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths). The upgrade is one-way:
1.x cannot open a v2 database. alpha.3 through alpha.6 share schema v2, so
upgrading from alpha.5 does not migrate the database again.

## What changed in alpha.6

- **Windows binaries are built with clang.** The Windows host now compiles with
  the same LLVM frontend as macOS, iOS and Linux (`clang
  --target=...-windows-msvc` plus lld), still against the MSVC CRT and Windows
  SDK. One compiler frontend for every platform, and the release is smaller:
  the amd64 executable drops from 1.87 MB to 1.47 MB, the amd64 MSI from
  1,004 KB to 803 KB, the ARM64 MSI from 958 KB to 807 KB. `-Toolchain msvc`
  keeps the cl.exe build available.
- **CI and the release pipeline were rebuilt.** CI is five parallel jobs (web,
  core + headless smoke, Windows, macOS host, iOS) instead of seven with
  overlapping setup. A tag no longer runs the whole CI suite and then repeats
  lint and tests in the release: `release.yml` starts with one gate job, builds
  the Windows, macOS and iOS artifacts in parallel, and only publishes once
  every platform has uploaded. Windows CI installs the LLVM release the build is
  validated against instead of using whatever the runner image carries.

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
- Windows 10/11 on amd64 or ARM64. The Windows host needs the Microsoft Edge
  WebView2 Runtime (bundled with Windows 11; install it on Windows 10);
  the ARM64 builds only run on Windows on ARM.
- The Windows caption buttons are drawn by the page, not by the system, so
  hovering the maximize button does not open the Win11 snap-layout flyout;
  snapping via Win+arrow keys or dragging to a screen edge works.
- iPad/iPhone `.ipa`s are unsigned Release arm64 device builds (no signing
  team): sideload with your own signing tool.
