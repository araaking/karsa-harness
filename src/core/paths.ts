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
