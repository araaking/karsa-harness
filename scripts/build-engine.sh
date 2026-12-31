#!/usr/bin/env sh
# Builds `karsa` as one executable (the desktop app ships it). Works from any folder.
# Usage: sh scripts/build-engine.sh <outfile>
#
# The two --no-compile-autoload flags matter: without them the executable reads the `.env` of the
# folder it is started in, and runs the code its `bunfig.toml` preloads.
#
# The executable contains the Bun that builds it, so it must be the one in .bun-version, which CI tests
# with. KARSA_ANY_BUN=1 builds with another one, for a try-out. An executable you hand out on its own
# needs the licence files beside it: sh scripts/copy-notices.sh <folder>.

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

BUN_WANTED=$(tr -d '[:space:]' <"$REPO_ROOT/.bun-version")
BUN_FOUND=$(bun --version)
if [ "$BUN_FOUND" != "$BUN_WANTED" ] && [ "${KARSA_ANY_BUN:-}" != 1 ]; then
  printf 'build-engine: needs Bun %s (.bun-version), found %s. KARSA_ANY_BUN=1 builds with it all the same.\n' "$BUN_WANTED" "$BUN_FOUND" >&2
  exit 1
fi

OUT_DIR=$(dirname -- "$OUT")
mkdir -p "$OUT_DIR"

# Bun writes its intermediate files into the working folder and reads the bunfig.toml there: give it an
# empty one of its own, beside the output so the final rename stays on one file system.
WORK=$(mktemp -d "$OUT_DIR/.build-engine.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
# Smaller, but identifiers stay: the MCP SDK takes the names of its errors from its class names.
# --trim (Bun 1.5, still called experimental) leaves out Bun's own command line, which is half of the file.
bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --minify-whitespace --minify-syntax --trim \
  "$REPO_ROOT/src/cli/main.ts" --outfile "$OUT"
