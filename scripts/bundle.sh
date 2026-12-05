#!/bin/bash
# FreePlayer — build FreePlayer.app in build/macos/.
# Rebuilds the web bundle and the shell binary on every run, then packs the
# .app. The rebuild is cheap (vite is fast; ninja only recompiles changed Swift
# files), and skipping it is how a release shipped a stale frontend after an
# edit. Shared by `npm run bundle` and the CMake `bundle` target.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/core"
BUILD="${BUILD:-$ROOT/build/macos}"
DIST="$ROOT/dist"
BIN="${BIN:-$BUILD/FreePlayerShell}"
BUNDLE="$BUILD/FreePlayer.app"

# ── 1. web assets ──
# Always rebuild: an existing dist/ says nothing about the current source tree.
echo "[bundle] vite build..."
(cd "$ROOT" && node_modules/.bin/vite build)

# ── 2. shell binary ──
if [ ! -d "$BUILD" ] || [ ! -f "$BUILD/build.ninja" ]; then
  echo "[bundle] configuring cmake..."
  # swiftc called by its absolute path cannot locate the macOS SDK's standard
  # library ("unable to load standard library for target 'arm64-apple-macosx…")
  # — export SDKROOT so the CMake compiler probe succeeds (CI + local).
  SDKROOT="${SDKROOT:-$(xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)}" \
    cmake -S "$CORE" -B "$BUILD" -G Ninja
fi
# Always build: a binary left over from an earlier source tree is
# indistinguishable from a fresh one once it is inside the .app.
echo "[bundle] building shell binary..."
cmake --build "$BUILD"
[ -f "$BIN" ] || { echo "==> missing $BIN"; exit 2; }

# ── 3. app icon (from the single source of truth assets/logo.svg) ──
node "$ROOT/scripts/icons.mjs"

# ── 4. pack the bundle ──
echo "[bundle] packing $BUNDLE"
rm -rf "$BUNDLE"
mkdir -p "$BUNDLE/Contents/MacOS" "$BUNDLE/Contents/Resources/web"
cp "$BIN" "$BUNDLE/Contents/MacOS/FreePlayer"

# ── 4b. strip local symbols ──
# The unstripped binary carries a symbol table the app never reads at runtime
# (Swift's reflection metadata lives in __swift5_* sections, not in the symbol
# table), and it is a third of the executable: 662 KB -> 436 KB. Must run BEFORE
# codesign — modifying the Mach-O afterwards invalidates the signature.
# The build tree keeps its unstripped copy for debugging (build/macos/).
strip -x "$BUNDLE/Contents/MacOS/FreePlayer"
echo "[bundle] stripped binary: $(du -h "$BUNDLE/Contents/MacOS/FreePlayer" | cut -f1)"
cp -R "$DIST"/. "$BUNDLE/Contents/Resources/web/"
cp "$CORE/src/platform/apple/assets/FreePlayer.icns" "$BUNDLE/Contents/Resources/FreePlayer.icns"
# GPLv3 and the MIT notice must accompany every copy of the binary; the same
# texts are embedded in the web bundle for the in-app About dialog, but shipping
# the files keeps the .app compliant on its own (and matches SOURCE-DISTRIBUTION).
cp "$ROOT/LICENSE" "$BUNDLE/Contents/Resources/LICENSE"
cp "$ROOT/THIRD-PARTY-NOTICES.txt" "$BUNDLE/Contents/Resources/THIRD-PARTY-NOTICES.txt"
cp "$ROOT/SOURCE-DISTRIBUTION.md" "$BUNDLE/Contents/Resources/SOURCE-DISTRIBUTION.md"
cp "$CORE/src/platform/apple/macos/Info.plist" "$BUNDLE/Contents/Info.plist"

# ── 5. build version: <pkg.version> on tag builds, else <version>-<git-hash> ──
# (mirrors build-ios.sh so macOS and iPad carry the same version string)
VER=$(node -p "require('$ROOT/package.json').version")
if git -C "$ROOT" describe --tags --exact-match >/dev/null 2>&1; then
  BUILD_VERSION="$VER"
else
  HASH=$(git -C "$ROOT" rev-parse --short HEAD)
  BUILD_VERSION="$VER-$HASH"
fi
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $BUILD_VERSION" "$BUNDLE/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_VERSION" "$BUNDLE/Contents/Info.plist"
echo "[bundle] build version: $BUILD_VERSION"

# hardened runtime for release bundles (ad-hoc identity)
codesign --force --sign - --options runtime "$BUNDLE"
echo "==> $BUNDLE ready"