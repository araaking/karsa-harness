// Where Karsa keeps its files. Pure functions: the environment is passed in, never read here.

import { createHash } from "node:crypto";
import { join } from "node:path";

/** `KARSA_HOME` when set and not empty, else `<homedir>/.karsa`. */
export function resolveHome(env: Readonly<Record<string, string | undefined>>, homedir: string): string {
  const fromEnv = env.KARSA_HOME;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv;
  return join(homedir, ".karsa");
}

export function configPath(home: string): string {
  return join(home, "config.toml");
}

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
const MAX_SLUG = 60;

/**
 * Turns a working directory into one safe folder name: a readable slug plus a short hash.
 * Deterministic; two different directories never share a name (the hash tells them apart even
 * when the slugs collide). Windows paths ignore case and slash direction, so `C:\Work\App` and
 * `c:/work/app/` give the same name. The result only holds letters, digits, `.`, `_` and `-`.
 */
export function encodeCwd(cwd: string): string {
  const windows = WINDOWS_DRIVE.test(cwd) || cwd.startsWith("\\\\");
  let canonical = cwd.replace(/\\/g, "/");
  if (windows) canonical = canonical.toLowerCase();
  canonical = canonical.length > 1 ? canonical.replace(/\/+$/, "") : canonical;
  const slug = canonical
    .replace(/[^A-Za-z0-9._]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(-MAX_SLUG)
    .replace(/^[-.]+/, "");
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 10);
  return slug === "" ? hash : `${slug}-${hash}`;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** UTC `YYYYMMDDTHHMMSS`, safe in file names. */
export function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  return (
    `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

/** `<home>/sessions/<encoded-cwd>/<timestamp>_<id>/`; holds `session.jsonl` and `outputs/`. */
export function sessionDir(home: string, cwd: string, sessionId: string, createdAtMs: number): string {
  return join(home, "sessions", encodeCwd(cwd), `${formatTimestamp(createdAtMs)}_${sessionId}`);
}

export function sessionLogPath(dir: string): string {
  return join(dir, "session.jsonl");
}

export function sessionOutputsDir(dir: string): string {
  return join(dir, "outputs");
}

/** `<home>/projects/<encoded-cwd>/permissions.json`: the "always" answers of one project. */
export function permissionsPath(home: string, cwd: string): string {
  return join(home, "projects", encodeCwd(cwd), "permissions.json");
}
