#!/usr/bin/env sh
# Builds `karsa` as one executable (the desktop app ships it). Works from any folder.
# Usage: sh scripts/build-engine.sh <outfile>
#
# The two --no-compile-autoload flags matter: without them the executable reads the `.env` of the
# folder it is started in, and runs the code its `bunfig.toml` preloads.

set -eu

if [ "$#" -ne 1 ]; then
  printf 'Usage: sh scripts/build-engine.sh <outfile>\n' >&2
  exit 2
fi

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
case "$1" in
  /* | ?:*) OUT=$1 ;;
  *) OUT=$(pwd)/$1 ;;
esac
OUT_DIR=$(dirname -- "$OUT")
mkdir -p "$OUT_DIR"

# Bun writes its intermediate files into the working folder and reads the bunfig.toml there: give it an
# empty one of its own, beside the output so the final rename stays on one file system.
WORK=$(mktemp -d "$OUT_DIR/.build-engine.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  "$REPO_ROOT/src/cli/main.ts" --outfile "$OUT"
