#!/usr/bin/env sh
# Copies the licence files that go with a built Karsa into each folder given.
# Usage: sh scripts/copy-notices.sh [--blood <toolchain folder>] <folder>...
#   LICENSE, NOTICE, THIRD_PARTY_NOTICES.md             always
#   Blood-THIRD-PARTY-NOTICES.md, UNICODE-LICENSE.txt   with --blood: the ones of the toolchain that built the app
# Nothing is copied unless every file is there. scripts/build-desktop.sh runs it before it signs the app: a
# file added to a signed bundle breaks the signature.

set -eu

BLOOD_FOLDER=""
if [ "${1:-}" = --blood ] && [ "$#" -ge 2 ]; then
  BLOOD_FOLDER=$2
  shift 2
fi
case "${1:-}" in
  "" | -*)
    printf 'Usage: sh scripts/copy-notices.sh [--blood <toolchain folder>] <folder>...\n' >&2
    exit 2
    ;;
esac

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
MISSING=0
need() {
  # Empty counts as missing.
  [ -s "$1" ] || {
    printf 'copy-notices: missing: %s\n' "$1" >&2
    MISSING=1
  }
}
for name in LICENSE NOTICE THIRD_PARTY_NOTICES.md; do need "$REPO_ROOT/$name"; done
if [ -n "$BLOOD_FOLDER" ]; then
  for name in THIRD-PARTY-NOTICES.md UNICODE-LICENSE.txt; do need "$BLOOD_FOLDER/$name"; done
fi
[ "$MISSING" -eq 0 ] || exit 1

for folder in "$@"; do
  for name in LICENSE NOTICE THIRD_PARTY_NOTICES.md; do cp "$REPO_ROOT/$name" "$folder/$name"; done
  if [ -n "$BLOOD_FOLDER" ]; then
    cp "$BLOOD_FOLDER/THIRD-PARTY-NOTICES.md" "$folder/Blood-THIRD-PARTY-NOTICES.md"
    cp "$BLOOD_FOLDER/UNICODE-LICENSE.txt" "$folder/UNICODE-LICENSE.txt"
  fi
done
