#!/bin/bash
# FreePlayer — clean build artifacts
#   pnpm run clean         removes dist/, build/macos/, build/release/ and the
#                          generated icon rasters (source untouched)
#   pnpm run clean:all     also removes every untracked/ignored file (node_modules, .DS_Store…),
#                          back to fresh-clone state, keeping .superpowers/ and docs/
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$1" = "--all" ] || [ "$1" = "all" ]; then
  echo "[clean] removing all untracked and ignored files (keeping .superpowers/ and docs/)"
  git -C "$ROOT" clean -fdx -e .superpowers -e docs -e docs/superpowers
  echo "==> clean:all done (run 'pnpm install' to restore node_modules)"
  exit 0
fi

echo "[clean] removing dist/"
rm -rf "$ROOT/dist"
echo "[clean] removing build/macos/"
rm -rf "$ROOT/build/macos"
echo "[clean] removing build/release/"
rm -rf "$ROOT/build/release"
echo "[clean] removing build/ios-derived/"
rm -rf "$ROOT/build/ios-derived"
echo "[clean] removing generated icon rasters (FreePlayer-1024.png, FreePlayer.icns)"
rm -f "$ROOT/core/src/platform/apple/assets/FreePlayer-1024.png" "$ROOT/core/src/platform/apple/assets/FreePlayer.icns"
echo "==> clean done"
