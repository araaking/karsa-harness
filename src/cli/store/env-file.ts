// Loads and saves API keys in `<KARSA_HOME>/.env` (mode 0600 on POSIX), matching the
// existing `api_key_env` model: `config.toml` still stores only variable names, never secrets.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writePrivateFile } from "../../shared/atomic-file";
import { isEnvVarName } from "../../shared/env-name";
import type { Env } from "../deps";

/** Variables that `<home>/.env` must never set (prevents trust or loader hijacking). */
const BLOCKED_ENV_NAMES = new Set([
  "karsa_home",
  "karsa_trust_project",
  "path",
  "home",
  "userprofile",
  "shell",
  "node_options",
  "bun_options",
  "ld_preload",
  "ld_library_path",
  "dyld_insert_libraries",
  "dyld_library_path",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function envFilePath(home: string): string {
  return join(home, ".env");
}

function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\(["\\n])/g, (_, ch: string) => (ch === "n" ? "\n" : ch));
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1);
  }
  return t;
}

function quoteValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Parses KEY=value lines from a `.env` file, skipping comments, blanks, and invalid/blocked names. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (FORBIDDEN_KEYS.has(key) || !isEnvVarName(key)) continue;
    if (BLOCKED_ENV_NAMES.has(key.toLowerCase())) continue;
    out[key] = unquote(line.slice(eq + 1));
  }
  return out;
}

export async function loadEnvFile(path: string): Promise<Record<string, string>> {
  try {
    return parseEnvFile(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as { code?: string } | null)?.code === "ENOENT") return {};
    throw e;
  }
}

/**
 * Merges `<home>/.env` underneath `env`: any non-empty variable already set in the shell wins.
 * Values from `<home>/.env` are never printed and stay stripped from child shells by `secretEnvNames`
 * and `filterSecretEnv`.
 */
export async function mergeHomeEnv(home: string, env: Env): Promise<Env> {
  const stored = await loadEnvFile(envFilePath(home));
  const keys = Object.keys(stored);
  if (keys.length === 0) return env;
  const out: Record<string, string | undefined> = { ...env };
  for (const k of keys) {
    if ((out[k] ?? "") === "") out[k] = stored[k];
  }
  return out;
}

/** Saves or updates one variable in `<home>/.env` atomically (mode 0600 on POSIX), keeping other lines intact. */
export async function saveEnvVar(home: string, name: string, value: string): Promise<string> {
  if (!isEnvVarName(name) || FORBIDDEN_KEYS.has(name) || BLOCKED_ENV_NAMES.has(name.toLowerCase())) {
    throw new Error(`Refusing to save invalid or protected environment variable "${name}".`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`The value for ${name} must be a single line with no control characters.`);
  }
  const path = envFilePath(home);
  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch (e) {
    if ((e as { code?: string } | null)?.code !== "ENOENT") throw e;
  }
  const entry = `${name}=${quoteValue(value)}`;
  const lines = existing === "" ? [] : existing.replace(/\r?\n$/, "").split(/\r?\n/);
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
  let replaced = false;
  const next = lines.flatMap((line) => {
    if (!matcher.test(line)) return [line];
    if (replaced) return []; // The last line wins when read, so an old duplicate would undo the change.
    replaced = true;
    return [entry];
  });
  if (!replaced) next.push(entry);
  await writePrivateFile(path, `${next.join("\n")}\n`);
  return path;
}
