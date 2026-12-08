# FreePlayer 2.0.0-alpha.5

## This is an alpha, not a production release

2.0 is the engine rewrite (portable C++ core + thin native hosts). The UI is
unchanged from alpha.4; alpha.5 ships the Windows host, so the same web bundle
and the same core now run natively on Windows in addition to macOS and
iPad/iPhone.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths). The upgrade is one-way:
1.x cannot open a v2 database. alpha.3, alpha.4 and alpha.5 share schema v2, so
upgrading from alpha.4 does not migrate the database again.

## What changed in alpha.5

- **Native Windows host.** Win32 window + WebView2, no Electron and no Node at
  runtime: the host serves `dist/` and Range-capable library audio from a
  loopback HTTP server and talks to the page over `window.chrome.webview`.
  Tray menu (show/hide, playback, quit), close-to-tray, global media keys,
  native file/folder pickers, run-at-login, the separate EQ window and single
  instance. The window is frameless with self-drawn caption buttons (drag,
  double-click maximize, system menu on right-click); dark mode follows the OS.
- **Windows installers.** Every Windows release ships both architectures, as a
  portable zip and a per-user MSI: `FreePlayer-<version>-win-{amd64,arm64}.msi`
  installs to `%LOCALAPPDATA%\Programs\FreePlayer` with a Start-menu shortcut
  and needs no administrator rights. A newer MSI upgrades in place (one entry
  in Apps & features); installing an older one is refused. The MSI does not
  embed the WebView2 Runtime: if it is missing, FreePlayer asks before opening
  Microsoft's online installer.
- **Smaller release binaries.** Windows release builds use LTO and compile the
  SQLite amalgamation with the features the core never calls omitted.
- **CI.** Platform-neutral core tests now run on Linux (clang + libc++, plus a
  symlinked-TMPDIR pass that covers macOS `/var`); the Windows runner runs the
  core tests and the host `--self-test` and cross-compiles ARM64, so a broken
  Windows build fails CI instead of a release.
- **Build scripts.** Windows builds work from a checkout whose path contains
  spaces, and `pnpm build:msi` runs on stock Windows PowerShell instead of
  requiring PowerShell 7.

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
