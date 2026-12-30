#!/usr/bin/env sh
# Builds the Mac app and its disk image (Apple Silicon, macOS 15+):
#   dist/Karsa.app          Contents/MacOS/Karsa (the Blood UI), Contents/Resources/karsa-engine
#   dist/Karsa-<ver>.dmg    the app and a shortcut to /Applications
# Both carry the licence files (scripts/copy-notices.sh).
# Signed ad hoc (no certificate, not notarized). Works from any folder; no options.
# Needs bun and Blood 0.0.27 (BLOOD=<path> names another `blood`); codesign, hdiutil and plutil are macOS's.
# Any step that fails ends the script with its name; the previous dist/ output is then left as it was.

set -eu

MAX_APP_BYTES=150000000

STEP="start"
WORK=""
step() {
  STEP=$1
  printf '==> %s\n' "$STEP"
}
# The app and the image change together: while the new image is still in $WORK, the swap is unfinished.
put_back() {
  [ "$STEP" = "move to dist/" ] && [ -e "$WORK/$DMG_NAME" ] || return 0
  # The new app is in dist/ once it has left the work folder.
  { [ -e "$APP" ] || rm -rf "$DIST/Karsa.app"; } &&
    { [ ! -e "$WORK/old.app" ] || mv "$WORK/old.app" "$DIST/Karsa.app"; }
}
finish() {
  status=$?
  if put_back; then
    [ -z "$WORK" ] || rm -rf "$WORK"
  else
    printf 'build-desktop: the previous app could not be put back, it is %s\n' "$WORK/old.app" >&2
  fi
  [ "$status" -eq 0 ] || printf 'build-desktop: FAILED at step "%s" (exit %s)\n' "$STEP" "$status" >&2
}
trap finish EXIT
trap 'exit 130' INT TERM

fail() {
  printf 'build-desktop: %s\n' "$1" >&2
  exit 1
}

step "check the machine and the tools"
[ "$(uname -s)" = Darwin ] || fail "only macOS can build the app"
[ "$(uname -m)" = arm64 ] || fail "only Apple Silicon is supported"
if [ -z "${BLOOD:-}" ]; then
  BLOOD=$HOME/.blood/bin/blood
  [ -x "$BLOOD" ] || BLOOD=$(command -v blood) || fail "blood not found (install Blood 0.0.27, or set BLOOD=<path>)"
fi
[ -x "$BLOOD" ] || fail "BLOOD=$BLOOD is not a program"
# The app is built from the package folder, where a relative path would name something else.
case "$BLOOD" in /*) ;; *) BLOOD=$(pwd)/$BLOOD ;; esac
command -v bun >/dev/null || fail "bun not found"

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PACKAGE="$REPO_ROOT/blood/karsa_desktop"
DIST="$REPO_ROOT/dist"
VERSION=$(plutil -extract CFBundleShortVersionString raw "$PACKAGE/macos/Info.plist")
# Inside dist, so the finished files are moved into place on one file system.
mkdir -p "$DIST"
WORK=$(mktemp -d "$DIST/.build-desktop.XXXXXX")
APP="$WORK/image/Karsa.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

step "add the licence files"
# First, so that a missing one stops the build at once, and before the signature, which covers them.
# Blood keeps its own beside the compiler; `blood` may be a link to it.
sh "$REPO_ROOT/scripts/copy-notices.sh" --blood "$(dirname -- "$(realpath "$BLOOD")")" "$APP/Contents/Resources" "$WORK/image"

step "build the engine"
sh "$REPO_ROOT/scripts/build-engine.sh" "$APP/Contents/Resources/karsa-engine"

step "build the app (release)"
# Blood reads package.blood from the working folder, and keeps its cache there (ignored by git).
(cd "$PACKAGE" && BLOOD_CACHE_MAX_GB=${BLOOD_CACHE_MAX_GB:-3} "$BLOOD" build karsa_desktop.main --release -o "$APP/Contents/MacOS/Karsa")

step "assemble the bundle"
cp "$PACKAGE/macos/Info.plist" "$APP/Contents/Info.plist"
cp "$PACKAGE/macos/icon.icns" "$APP/Contents/Resources/icon.icns"
plutil -lint "$APP/Contents/Info.plist"
[ -x "$APP/Contents/MacOS/Karsa" ] || fail "the app's executable is missing"
[ -x "$APP/Contents/Resources/karsa-engine" ] || fail "the engine is missing"

step "sign ad hoc, inside out"
# Finder attributes would make codesign refuse the bundle.
xattr -cr "$APP"
codesign --force --sign - --identifier dev.karsa.desktop.engine "$APP/Contents/Resources/karsa-engine"
codesign --force --sign - "$APP"

step "verify the signature"
codesign --verify --deep --strict --verbose=2 "$APP"

step "check the size"
# Assigned first: a failing `find` must end the script, not give a small total.
SIZES=$(find "$APP" -type f -exec stat -f %z {} +)
TOTAL=0
for size in $SIZES; do TOTAL=$((TOTAL + size)); done
printf 'Karsa.app: %s bytes (limit %s)\n' "$TOTAL" "$MAX_APP_BYTES"
[ "$TOTAL" -le "$MAX_APP_BYTES" ] || fail "Karsa.app is larger than the limit"

step "make the disk image"
ln -s /Applications "$WORK/image/Applications"
DMG_NAME="Karsa-$VERSION.dmg"
hdiutil create -quiet -volname Karsa -srcfolder "$WORK/image" -fs HFS+ -format UDZO "$WORK/$DMG_NAME"
hdiutil verify -quiet "$WORK/$DMG_NAME"

step "move to dist/"
# Set aside, not deleted: `put_back` returns it if the new one does not get there.
[ ! -e "$DIST/Karsa.app" ] || mv "$DIST/Karsa.app" "$WORK/old.app"
mv "$APP" "$DIST/Karsa.app"
mv -f "$WORK/$DMG_NAME" "$DIST/$DMG_NAME"
printf 'Built %s\n      %s (%s bytes)\n' "$DIST/Karsa.app" "$DIST/$DMG_NAME" "$(stat -f %z "$DIST/$DMG_NAME")"
