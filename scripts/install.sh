#!/usr/bin/env sh
# Installs Karsa Harness on Linux/macOS, ensures `karsa` works from any folder, and runs `karsa setup`.
# Usage (from the repo folder):
#   sh scripts/install.sh             # installs and runs `karsa setup`
#   sh scripts/install.sh --no-setup  # install only (skip `karsa setup`)
#   sh scripts/install.sh --shim-only # only rewrite the `karsa` launcher (`karsa update` runs this)

set -eu

RUN_SETUP=1
SHIM_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-setup) RUN_SETUP=0 ;;
    --setup) RUN_SETUP=1 ;;
    --shim-only) SHIM_ONLY=1 ;;
    *)
      printf 'Unknown argument: %s\nUsage: sh scripts/install.sh [--no-setup|--shim-only]\n' "$arg" >&2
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

LINKED=1
if [ "$SHIM_ONLY" -eq 0 ]; then
  cd "$REPO_ROOT"
  printf 'Installing dependencies...\n'
  bun install --production --frozen-lockfile
  printf 'To develop Karsa, run `bun install` in %s to get the dev dependencies.\n' "$REPO_ROOT"

  printf 'Linking karsa...\n'
  bun link || { LINKED=0; printf 'warning: bun link failed; falling back to a wrapper shim.\n' >&2; }
fi

# Every way to start Karsa must keep Bun from reading the current folder's bunfig.toml and .env.
# The link of `bun link` does that through the `env -S` shebang of src/cli/main.ts, which some `env`
# (BusyBox) does not understand; the wrapper shim passes the flags itself.
mkdir -p "$BUN_BIN"
SHIM="$BUN_BIN/karsa"
HAS_ENV_S=1
env -S true >/dev/null 2>&1 || HAS_ENV_S=0
WRITE_SHIM=0
if [ -L "$SHIM" ]; then
  if [ "$LINKED" -eq 0 ] || [ "$HAS_ENV_S" -eq 0 ]; then WRITE_SHIM=1; fi
elif [ -e "$SHIM" ]; then
  # A wrapper from an earlier install is rewritten; anybody else's file is left alone.
  if grep -q 'src/cli/main\.ts' "$SHIM"; then WRITE_SHIM=1; fi
elif [ "$HAS_ENV_S" -eq 0 ] || ! command -v karsa >/dev/null 2>&1; then
  WRITE_SHIM=1
fi

escaped_entry=$(printf '%s' "$ENTRY" | sed "s/'/'\\\\''/g")
# `--shim-only` never takes `karsa` away from another checkout. `-ef` sees through symlinks.
if [ "$SHIM_ONLY" -eq 1 ] && [ -e "$SHIM" ] && ! [ "$SHIM" -ef "$ENTRY" ] && ! grep -qF -- "$escaped_entry" "$SHIM"; then
  old_entry=$(sed -n "s/.* run '\(.*\)' \"\$@\"\$/\1/p" "$SHIM")
  [ "$old_entry" -ef "$ENTRY" ] || WRITE_SHIM=0
fi

if [ "$WRITE_SHIM" -eq 1 ]; then
  bun_bin_path=$(command -v bun)
  escaped_bun=$(printf '%s' "$bun_bin_path" | sed "s/'/'\\\\''/g")
  # Never write through the link: that would overwrite src/cli/main.ts.
  rm -f "$SHIM"
  printf '#!/usr/bin/env sh\nexec '\''%s'\'' --no-env-file --config=/dev/null run '\''%s'\'' "$@"\n' "$escaped_bun" "$escaped_entry" > "$SHIM"
  chmod +x "$SHIM"
  printf 'Created wrapper shim at %s\n' "$SHIM"
fi

if [ "$SHIM_ONLY" -eq 1 ]; then
  exit 0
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
