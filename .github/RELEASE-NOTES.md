# FreePlayer 2.0.0-alpha.1

## This is an alpha, not a production release

2.0 is the engine rewrite, not a feature drop: the same UI, playlists, stats,
plugins and formats, but the implementation moved from a Swift shell to a
portable C++ core shared by every platform. Treat this build as a preview.

**Back up your library before launching it.** The first run upgrades
`tracks.db` to schema v2 (library-relative paths, so one library can be opened
on macOS and, later, Windows). The upgrade is one-way: 1.x cannot open a v2
database. To roll back, restore the pre-upgrade databases and the 1.x app.

## What changed

- **One implementation tree.** Data, metadata parsers, BS.1770 loudness, the
  import pipeline, path/symlink policy, HTTP SSRF policy, the bridge registry
  and URL-scheme serving (assets + media Range) now live in `core/` as
  platform-neutral C++ with a plain-C ABI. The macOS/iOS hosts are thin Swift
  adapters (WebKit, windows/tray, dialogs, audio session, AVFoundation/ImageIO/
  URLSession mechanisms).
- **Screen-reader-able bridge contract.** `window.freeplayer` is one shared JS
  file (`core/bridge/fp-shim.js`) with WebKit, loopback-HTTP, WebView2 and
  Android transports; 46 of the 56 methods are served by the core, the rest are
  native platform actions.
- **Portable library paths.** `tracks.db` schema v2 stores paths relative to
  the library root while every API still returns absolute paths, so a library
  on an external drive survives being opened at a different path/OS.
- **Headless verification.** `pnpm run smoke:headless` boots a C++ devhost
  (loopback HTTP + real `dist/`) and drives headless Chrome: bridge calls,
  a real import, persistence, HTML5 audio decoding with Web Audio analysis and
  seek, rendering, clean console. It runs alongside 383 C++ unit tests.
- **Here be dragons on Windows.** The Windows host is not part of this alpha.
  It will be C++/Win32 + WebView2 (C# was rejected: the .NET runtime cost
  conflicts with the no-runtime-dependency constraint).

## Notes

- macOS build is ad-hoc signed (not notarized): first launch requires
  right-click → Open, or `xattr -d com.apple.quarantine <path>`.
- macOS 13+ / Apple Silicon; iPadOS 17+ / iOS 17+.
- The iOS XCTest target builds in this environment but execution depends on
  Xcode's simulator test runner, which is not reliable on every machine yet.
