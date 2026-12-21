#!/usr/bin/env sh
# Installs Karsa Harness on Linux/macOS, ensures `karsa` works from any folder, and runs `karsa setup`.
# Usage (from the repo folder):
#   sh scripts/install.sh             # installs and runs `karsa setup`
#   sh scripts/install.sh --no-setup  # install only (skip `karsa setup`)

set -eu

RUN_SETUP=1
for arg in "$@"; do
  case "$arg" in
    --no-setup) RUN_SETUP=0 ;;
    --setup) RUN_SETUP=1 ;;
    *)
      printf 'Unknown argument: %s\nUsage: sh scripts/install.sh [--no-setup]\n' "$arg" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
ENTRY="$REPO_ROOT/src/cli/main.ts"
BUN_BIN="${BUN_INSTALL:-$HOME/.bun}/bin"

if ! command -v bun >/dev/null 2>&1; then
  if [ -x "$BUN_BIN/bun" ]; then
    PATH="$BUN_BIN:$PATH"
    export PATH
  else
    printf 'Bun is not installed. Install it first with:\n  curl -fsSL https://bun.sh/install | bash\n' >&2
    exit 1
  fi
fi

cd "$REPO_ROOT"
printf 'Installing dependencies...\n'
bun install --production --frozen-lockfile
printf 'To develop Karsa, run `bun install` in %s to get the dev dependencies.\n' "$REPO_ROOT"

printf 'Linking karsa...\n'
bun link || printf 'warning: bun link failed; falling back to a wrapper shim.\n' >&2

mkdir -p "$BUN_BIN"
if [ ! -e "$BUN_BIN/karsa" ] && ! command -v karsa >/dev/null 2>&1; then
  SHIM="$BUN_BIN/karsa"
  escaped_entry=$(printf '%s' "$ENTRY" | sed "s/'/'\\\\''/g")
  bun_bin_path=$(command -v bun)
  escaped_bun=$(printf '%s' "$bun_bin_path" | sed "s/'/'\\\\''/g")
  printf '#!/usr/bin/env sh\nexec '\''%s'\'' run '\''%s'\'' "$@"\n' "$escaped_bun" "$escaped_entry" > "$SHIM"
  chmod +x "$SHIM"
  printf 'Created wrapper shim at %s\n' "$SHIM"
fi

case ":$PATH:" in
  *":$BUN_BIN:"*) ;;
  *)
    PATH="$BUN_BIN:$PATH"
    export PATH
    printf 'Note: add %s to your PATH (e.g. export PATH="%s:$PATH" in your shell profile).\n' "$BUN_BIN" "$BUN_BIN"
    ;;
esac

if [ "$RUN_SETUP" -eq 1 ]; then
  exec karsa setup
fi

printf '\nDone! Try:\n  karsa setup\n  karsa doctor\n'
