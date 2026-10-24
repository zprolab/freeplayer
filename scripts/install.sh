#!/bin/bash
# FreePlayer — install the app bundle
#   npm run install:app            → /Applications
#   npm run install:app ~/Desktop   → ~/Desktop
# NOTE: the script is NOT named "install" in package.json — npm/pnpm treat
# "install" as a lifecycle hook that runs on every `pnpm install`, which would
# build the macOS shell on CI runners (and fail on non-macOS). See e79bfb0.
# Builds FreePlayer.app on demand (via scripts/bundle.sh), then copies it in.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:-/Applications}"
APP="$ROOT/shell/build/FreePlayer.app"

echo "[install] bundling FreePlayer.app..."
bash "$ROOT/scripts/bundle.sh"

if [ ! -d "$TARGET" ]; then
  echo "==> target directory missing: $TARGET" >&2
  exit 1
fi

# A running instance blocks replacement — ask the user to quit it first.
if pgrep -x FreePlayer >/dev/null 2>&1; then
  echo "==> FreePlayer is running — quit it before installing." >&2
  exit 1
fi

echo "[install] installing to $TARGET/FreePlayer.app"
rm -rf "$TARGET/FreePlayer.app"
ditto "$APP" "$TARGET/FreePlayer.app"
# bundle.sh already signed with the hardened runtime; a plain copy keeps that
# signature. Only re-sign when the copy broke it — and then keep the same
# --options runtime, because dropping it silently downgraded the installed app
# (and `|| true` hid any signing failure).
if ! codesign --verify --deep --strict "$TARGET/FreePlayer.app" >/dev/null 2>&1; then
  echo "[install] re-signing (hardened runtime, ad-hoc)"
  codesign --force --sign - --options runtime "$TARGET/FreePlayer.app"
fi
codesign --verify --deep --strict "$TARGET/FreePlayer.app"
echo "==> installed: $TARGET/FreePlayer.app"