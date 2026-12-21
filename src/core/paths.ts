import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Secret-looking files, by base name (case-insensitive). Shared between `tools` and `permissions`
 * so directory search (`grep`) and single-file `read` enforce the exact same boundary.
 */
export function isSecretPath(p: string): boolean {
  const base = (p.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (base === "") return false;
  if (base === ".env") return true;
  if (base.startsWith(".env.")) return !/^\.env\.(example|sample|template|dist)$/.test(base);
  if (/\.(pem|key|p12|pfx|jks|keystore|secret)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  if ([".npmrc", ".netrc", ".pypirc", ".git-credentials", "credentials"].includes(base)) return true;
  return base.startsWith("credentials.") || base.startsWith("secrets.");
}

/** Lowercased, trailing dots/spaces removed (Windows ignores them), to compare one path segment. */
function segmentKey(seg: string): string {
  return seg.replace(/[. ]+$/, "").toLowerCase();
}

/**
 * Targets that must never ride on a session grant, an "always in this folder" rule or `--allow-all`
 * (they stay one-by-one prompts; only an explicit config rule can allow them): any `.git` path
 * segment (hooks and repo config run code), plus any segment the caller adds in `extraSegments`
 * (the caller owns the name of its own data folder). Windows spellings count too: case, trailing
 * dots/spaces and the `GIT~1` short name.
 */
export function isProtectedPath(p: string, extraSegments: readonly string[] = []): boolean {
  const extras = new Set(extraSegments.map(segmentKey));
  for (const seg of p.split(/[\\/]/)) {
    const key = segmentKey(seg);
    if (key === "") continue;
    if (key === ".git" || /^git~\d+$/.test(key) || extras.has(key)) return true;
  }
  return false;
}

const MAX_SYMLINK_HOPS = 32;

/**
 * Resolves `target` through any symlinks — including dangling leaf symlinks and symlinks on an
 * existing ancestor of a not-yet-created path — so lexical paths cannot smuggle escapes out of a
 * directory. Returns `undefined` on a symlink loop (callers should fail closed).
 */
export function realExistingSync(target: string): string | undefined {
  let current = resolve(target);
  let tail: string[] = [];
  let hops = 0;

  for (;;) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        if (++hops > MAX_SYMLINK_HOPS) return undefined;
        const linkTarget = readlinkSync(current);
        const dest = resolve(dirname(current), linkTarget);
        current = tail.length > 0 ? join(dest, ...tail) : dest;
        tail = [];
        continue;
      }
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ELOOP") return undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = dirname(current);
        if (parent === current) {
          return tail.length > 0 ? join(current, ...tail) : current;
        }
        tail.unshift(basename(current));
        current = parent;
        continue;
      }
      return tail.length > 0 ? join(current, ...tail) : current;
    }
  }
}
