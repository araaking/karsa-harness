#!/usr/bin/env sh
# Builds the WebAssembly kernels (blood/karsa_perms, karsa_search, karsa_compute) and writes
# blood/kernels.sha256: the hash of each kernel and of every source it is built from.
# Usage: sh scripts/build-kernels.sh           # rebuild the kernels in place and write the record
#        sh scripts/build-kernels.sh --check   # rebuild them in a temp folder and compare; writes nothing
#
# The output is the same byte for byte only with these tools (on any path; seen on Linux x86-64). Blood
# compiles the kernels with the clang and wasm-ld it finds, so their version counts too. Debian 13 has them:
# `apt install clang-19 lld-19`. BLOOD=<path> names another `blood`.
# test/shared/release-files.test.ts compares the record with the files on every test run, without Blood. It
# cannot tell a record written by hand from one written here: `--check` can, and CI runs it.

set -eu
# The order of the sources in the record.
export LC_ALL=C

BLOOD_VERSION=0.0.26
LLVM_VERSION=19.1.7
KERNELS="karsa_perms karsa_search karsa_compute"
RECORD=blood/kernels.sha256

fail() {
  printf 'build-kernels: %s\n' "$1" >&2
  exit 1
}

CHECK=0
case "$#:${1:-}" in
  0:) ;;
  1:--check) CHECK=1 ;;
  *)
    printf 'Usage: sh scripts/build-kernels.sh [--check]\n' >&2
    exit 2
    ;;
esac

if [ -z "${BLOOD:-}" ]; then
  BLOOD=$HOME/.blood/toolchains/v$BLOOD_VERSION/blood
  [ -x "$BLOOD" ] || BLOOD=$HOME/.blood/bin/blood
  [ -x "$BLOOD" ] || BLOOD=$(command -v blood) || fail "blood not found (install Blood $BLOOD_VERSION, or set BLOOD=<path>)"
fi
# The kernels are built from their own folders, where a relative path would name something else.
case "$BLOOD" in /*) ;; *) BLOOD=$(pwd)/$BLOOD ;; esac

# `needs <name> <version> <command...>`: the first line that names a version must name this one.
needs() {
  name=$1 want=$2
  shift 2
  got=$("$@" --version 2>/dev/null | sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | sed -n 1p) || got=""
  [ "$got" = "$want" ] || fail "needs $name $want, found ${got:-none} ($1)"
}
needs Blood "$BLOOD_VERSION" "$BLOOD"
needs clang "$LLVM_VERSION" "clang-${LLVM_VERSION%%.*}"
needs wasm-ld "$LLVM_VERSION" "${BLOOD_WASM_LD:-wasm-ld-${LLVM_VERSION%%.*}}"
# It changes the instructions the kernels are compiled to.
unset BLOOD_CPU

REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$REPO_ROOT"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/build-kernels.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM

if command -v sha256sum >/dev/null; then sha256() { sha256sum "$@"; }; else sha256() { shasum -a 256 "$@"; }; fi

{
  printf '# Written by scripts/build-kernels.sh, not by hand: the kernels and what they were built from.\n'
  printf '# Blood %s, clang and wasm-ld %s\n' "$BLOOD_VERSION" "$LLVM_VERSION"
} >"$WORK/record"
for kernel in $KERNELS; do
  printf '==> %s\n' "$kernel"
  mkdir "$WORK/$kernel"
  for source in "blood/$kernel"/*.blood "blood/$kernel/package.lock"; do
    # Tests are not compiled into a kernel.
    case "$source" in *_tests.blood) continue ;; esac
    cp "$source" "$WORK/$kernel/"
    sha256 "$source" >>"$WORK/record"
  done
  (cd "$WORK/$kernel" && "$BLOOD" build . --target wasm32-unknown-unknown --emit cdylib -o "$kernel.wasm")
  cmp -s "blood/$kernel/package.lock" "$WORK/$kernel/package.lock" || fail "$kernel: the build changed package.lock; commit the new lock first"
  # The name it has in the repository, not the one of the temp folder.
  sha256 "$WORK/$kernel/$kernel.wasm" | sed "s|  .*|  blood/$kernel/$kernel.wasm|" >>"$WORK/record"
done

if [ "$CHECK" -eq 1 ]; then
  STALE=""
  for kernel in $KERNELS; do
    cmp -s "blood/$kernel/$kernel.wasm" "$WORK/$kernel/$kernel.wasm" || STALE="$STALE $kernel"
  done
  [ -z "$STALE" ] || fail "not what the sources build:$STALE (run sh scripts/build-kernels.sh)"
  diff "$RECORD" "$WORK/record" || fail "$RECORD is out of date (run sh scripts/build-kernels.sh)"
  printf 'The committed kernels are what their sources build.\n'
else
  for kernel in $KERNELS; do cp "$WORK/$kernel/$kernel.wasm" "blood/$kernel/$kernel.wasm"; done
  cp "$WORK/record" "$RECORD"
  printf 'Wrote the kernels and %s\n' "$RECORD"
fi
