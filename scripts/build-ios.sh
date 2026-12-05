#!/bin/bash
# FreePlayer — build the iPad or standalone iPhone app via XcodeGen + xcodebuild.
#
# Platform flags:
#   --ipad          build the iPad target   (default)
#   --iphone        build the iPhone target
#
# Simulator flags (mutually exclusive; default: --no-simulator):
#   --simulator     build for simulator (unsigned)
#   --no-simulator  build for physical device
#
# Simulator device (only meaningful with --simulator):
#   --simulator-device <name>  a name from `xcrun simctl list devices available`.
#                              Default: auto-pick an available iPad (iPad target)
#                              or iPhone (iPhone target), preferring a booted
#                              one. SIM_DEVICE / SIM_DEST env vars override.
#
# Device flags (only valid with --no-simulator):
#   --device <UDID> physical-device UDID; enables signed build when --team given
#   --team   <ID>   Apple Developer team ID for code signing
#
# Packaging:
#   --ipa                  pack the built .app into an .ipa in build/release/
#
# Configuration:
#   --configuration <name> xcodebuild configuration; defaults to Debug for
#                          --simulator and Release for device builds
#
# Examples:
#   bash scripts/build-ios.sh --iphone --simulator
#   bash scripts/build-ios.sh --ipad --no-simulator --device XXX --team YYY --ipa
#   bash scripts/build-ios.sh --iphone --ipa   # unsigned device ipa
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT_DIR="$ROOT/core"
DIST="$ROOT/dist"
# One deterministic build directory: locating a product under
# ~/Library/.../DerivedData/FreePlayer-* used to pick whichever hash-suffixed
# directory the glob returned first, i.e. possibly a stale app.
DERIVED_DATA="${DERIVED_DATA:-$ROOT/build/ios-derived}"

# ── defaults ──
TARGET="FreePlayer"          # iPad
USE_SIMULATOR=0              # default: no-simulator (device)
DEVICE=""
TEAM=""
MAKE_IPA=0
CONFIGURATION=""             # empty → Debug for simulator, Release for device
SIM_DEVICE=""                # empty → auto-resolve from simctl

# ── parse args ──
while [ $# -gt 0 ]; do
  case "$1" in
    --ipad)          TARGET="FreePlayer";     shift ;;
    --iphone)        TARGET="FreePlayer-iPhone"; shift ;;
    --simulator)     USE_SIMULATOR=1;         shift ;;
    --no-simulator)  USE_SIMULATOR=0;         shift ;;
    --device)        DEVICE="$2"; shift 2 ;;
    --team)          TEAM="$2";   shift 2 ;;
    --ipa)           MAKE_IPA=1;  shift ;;
    --configuration) CONFIGURATION="$2"; shift 2 ;;
    --simulator-device) SIM_DEVICE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

# Shipped device artifacts default to Release; simulator compile checks to Debug.
if [ -z "$CONFIGURATION" ]; then
  if [ "$USE_SIMULATOR" = 1 ]; then CONFIGURATION="Debug"; else CONFIGURATION="Release"; fi
fi

# ── resolve destination ──
# Device names are not stable across Xcode releases (the old hardcoded
# "iPad Pro 13-inch (M5)" / "iPhone 17" simply do not exist on every machine:
# xcodebuild then fails with exit 70 and a wall of "destinations incompatible"
# output). Pick from what this Mac actually has, and let the caller override.
simctl_device_names() {
  xcrun simctl list devices available 2>/dev/null \
    | sed -n 's/^ *\(.*\) ([0-9A-Fa-f-]\{36\}).*$/\1/p'
}

resolve_simulator_device() {
  local prefix="$1" booted fallback
  booted="$(xcrun simctl list devices available 2>/dev/null \
    | sed -n 's/^ *\(.*\) ([0-9A-Fa-f-]\{36\}) (Booted).*$/\1/p' \
    | grep "$prefix" | head -1 || true)"
  fallback="$(simctl_device_names | grep "$prefix" | head -1 || true)"
  printf '%s' "${booted:-$fallback}"
}

if [ "$USE_SIMULATOR" = 1 ]; then
  if [ -n "${SIM_DEST:-}" ]; then
    # Backward-compatible full destination override.
    DEST="$SIM_DEST"
    echo "[ios] simulator destination: $DEST"
  else
    case "$TARGET" in
      FreePlayer)        SIM_PREFIX='^iPad' ;;
      FreePlayer-iPhone) SIM_PREFIX='^iPhone' ;;
    esac
    if [ -n "$SIM_DEVICE" ] && ! simctl_device_names | grep -Fxq "$SIM_DEVICE"; then
      echo "[ios] '$SIM_DEVICE' is not available here — picking one automatically." >&2
      SIM_DEVICE=""
    fi
    [ -n "$SIM_DEVICE" ] || SIM_DEVICE="$(resolve_simulator_device "$SIM_PREFIX")"
    if [ -z "$SIM_DEVICE" ]; then
      echo "==> no matching simulator is installed." >&2
      echo "    Install one in Xcode → Settings → Platforms, or pass --simulator-device <name>." >&2
      echo "    Available devices:" >&2
      simctl_device_names | sed 's/^/      /' >&2
      exit 2
    fi
    DEST="platform=iOS Simulator,name=$SIM_DEVICE"
    echo "[ios] simulator: $SIM_DEVICE"
  fi
else
  if [ -n "$DEVICE" ]; then
    DEST="platform=iOS,id=$DEVICE"
  else
    DEST="generic/platform=iOS"
  fi
fi

# ── 1. web assets (the Xcode pre-build script rsyncs dist/ into the bundle) ──
if [ ! -f "$DIST/index.html" ]; then
  echo "[ios] vite build..."
  (cd "$ROOT" && node_modules/.bin/vite build)
fi

# ── 2. icons (regenerate AppIcon + icns from assets/logo.svg) ──
echo "[ios] icons..."
(cd "$ROOT" && node scripts/icons.mjs)

# ── 3. build version: <pkg.version> on tag builds, else <version>-<git-hash> ──
VER=$(node -p "require('$ROOT/package.json').version")
if git -C "$ROOT" describe --tags --exact-match >/dev/null 2>&1; then
  FP_BUILD_VERSION="$VER"
else
  HASH=$(git -C "$ROOT" rev-parse --short HEAD)
  FP_BUILD_VERSION="$VER-$HASH"
fi
echo "[ios] build version: $FP_BUILD_VERSION"
export FP_BUILD_VERSION

# ── 4. Xcode project ──
echo "[ios] xcodegen generate..."
(cd "$PROJECT_DIR" && xcodegen generate)

# ── 5. build ──
if [ "$USE_SIMULATOR" = 1 ]; then
  echo "[ios] building $TARGET for simulator ($DEST, $CONFIGURATION)..."
  (cd "$PROJECT_DIR" && xcodebuild -project FreePlayer.xcodeproj -scheme "$TARGET" \
    -configuration "$CONFIGURATION" -destination "$DEST" -derivedDataPath "$DERIVED_DATA" build)
elif [ -n "$DEVICE" ]; then
  SIGN_ARGS=""
  if [ -n "$TEAM" ]; then
    SIGN_ARGS="DEVELOPMENT_TEAM=$TEAM CODE_SIGN_STYLE=Automatic"
  fi
  echo "[ios] building $TARGET for device $DEVICE${TEAM:+ (team $TEAM)} ($CONFIGURATION)..."
  # shellcheck disable=SC2086
  (cd "$PROJECT_DIR" && xcodebuild -project FreePlayer.xcodeproj -scheme "$TARGET" \
    -configuration "$CONFIGURATION" -destination "$DEST" -derivedDataPath "$DERIVED_DATA" -allowProvisioningUpdates \
    $SIGN_ARGS build)
else
  echo "[ios] building $TARGET for generic device (unsigned, $CONFIGURATION)..."
  (cd "$PROJECT_DIR" && xcodebuild -project FreePlayer.xcodeproj -scheme "$TARGET" \
    -configuration "$CONFIGURATION" -destination "$DEST" -derivedDataPath "$DERIVED_DATA" \
    CODE_SIGNING_ALLOWED=NO build)
fi

# ── 6. locate the product ──
if [ "$USE_SIMULATOR" = 1 ]; then
  PRODUCT_DIR="$CONFIGURATION-iphonesimulator"
else
  PRODUCT_DIR="$CONFIGURATION-iphoneos"
fi
APP="$DERIVED_DATA/Build/Products/$PRODUCT_DIR/${TARGET}.app"
[ -d "$APP" ] || { echo "==> built app not found at $APP" >&2; exit 3; }
echo "==> $APP"

# ── 7. pack an .ipa when requested (--ipa) ──
if [ "$MAKE_IPA" = 1 ]; then
  PKG=$(mktemp -d)
  mkdir -p "$PKG/Payload"
  cp -R "$APP" "$PKG/Payload/"
  OUT="$ROOT/build/release"
  mkdir -p "$OUT"
  STAMP=$(date +%Y%m%d-%H%M)
  if [ "$USE_SIMULATOR" = 0 ] && [ -n "$DEVICE" ] && [ -n "$TEAM" ]; then
    PLATFORM="ios-arm64"            # signed device build
  elif [ "$USE_SIMULATOR" = 0 ]; then
    PLATFORM="ios-arm64-unsigned"   # unsigned device build
  else
    PLATFORM="ios-simulator"        # simulator build
  fi
  IPA="$OUT/$TARGET-$VER-$PLATFORM-$STAMP.ipa"

  # ── verify what is actually being shipped ──
  # PLATFORM above is derived from the FLAGS, so a stale or mismatched product
  # would still be labelled "ios-arm64-unsigned" while containing a simulator
  # binary. Read the built app instead: LC_BUILD_VERSION's platform field is the
  # authoritative device/simulator marker (both are arm64 on Apple Silicon, so
  # `file` cannot tell them apart).
  BIN="$APP/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Info.plist")"
  # tr -d, not tr '\n' ' ': command substitution strips trailing NEWLINES, so a
  # trailing SPACE survived and "$BUILT_PLATFORM" was "IOS " — the check compared
  # "IOS " against "IOS", refused a perfectly good device build, and printed a
  # rejection message whose two halves looked identical. Strip all whitespace.
  BUILT_PLATFORM=$(vtool -show-build "$BIN" 2>/dev/null \
    | awk '/^ *platform /{print $2}' | sort -u | tr -d '[:space:]')
  case "$PLATFORM" in
    *simulator*) EXPECTED="IOSSIMULATOR" ;;
    *)           EXPECTED="IOS" ;;
  esac
  if [ "$BUILT_PLATFORM" != "$EXPECTED" ]; then
    echo "[ios] refusing to package: $PLATFORM declares $EXPECTED but the binary is ${BUILT_PLATFORM:-unknown}" >&2
    echo "[ios]   binary: $BIN" >&2
    rm -rf "$PKG"
    exit 4
  fi
  echo "[ios] verified $EXPECTED device binary ($(basename "$BIN"))"

  (cd "$PKG" && zip -qr "$IPA" Payload)
  rm -rf "$PKG"
  echo "==> $IPA"
fi
