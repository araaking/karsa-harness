#!/usr/bin/env sh
# Makes icon.icns from icon.svg with the tools macOS has (sips, iconutil). Run it after changing the SVG;
# the build uses the committed icon.icns.
# Usage: sh blood/karsa_desktop/macos/make-icon.sh

set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/karsa-icon.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

sips -s format png "$HERE/icon.svg" --out "$WORK/1024.png" >/dev/null
SET="$WORK/icon.iconset"
mkdir "$SET"
for size in 16 32 128 256 512; do
  double=$((size * 2))
  sips -z "$size" "$size" "$WORK/1024.png" --out "$SET/icon_${size}x${size}.png" >/dev/null
  sips -z "$double" "$double" "$WORK/1024.png" --out "$SET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$HERE/icon.icns"
printf '%s\n' "$HERE/icon.icns"
