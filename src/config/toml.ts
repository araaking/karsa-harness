// Reading TOML tables: the config errors and the typed getters that name the offending key.

import { isEnvVarName } from "../shared/env-name";

/** A problem with the config; `key` names the offending key (for example `llm.model`). */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly key?: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export class ConfigNotFoundError extends ConfigError {
  constructor(readonly path: string) {
    super(`No config found at ${path}. Run \`karsa setup\` first.`);
    this.name = "ConfigNotFoundError";
  }
}

export type Table = Record<string, unknown>;

export function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function describeType(v: unknown): string {
  if (Array.isArray(v)) return "an array";
  if (v instanceof Date) return "a date";
  if (v === null) return "null";
  return `a ${typeof v}`;
}

export function fail(key: string, message: string): never {
  throw new ConfigError(`Invalid config: ${key} ${message}`, key);
}

export function section(root: Table, name: string): Table {
  const v = root[name];
  if (v === undefined) return {};
  if (!isTable(v)) fail(name, `must be a table, got ${describeType(v)}.`);
  return v;
}

export function rejectUnknown(t: Table, prefix: string, allowed: readonly string[]): void {
  for (const k of Object.keys(t)) {
    if (!allowed.includes(k)) fail(`${prefix}.${k}`, `is not a known key. Known keys: ${allowed.join(", ")}.`);
  }
}

export function optString(t: Table, prefix: string, k: string): string | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string") fail(`${prefix}.${k}`, `must be a string, got ${describeType(v)}.`);
  return v;
}

export function reqString(t: Table, prefix: string, k: string): string {
  const v = optString(t, prefix, k);
  if (v === undefined) fail(`${prefix}.${k}`, "is required.");
  if (v.trim() === "") fail(`${prefix}.${k}`, "must not be empty.");
  return v;
}

export function optBool(t: Table, prefix: string, k: string): boolean | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") fail(`${prefix}.${k}`, `must be true or false, got ${describeType(v)}.`);
  return v;
}

/**
 * Upper bound (24 h) for every `*_timeout_s`. The harness multiplies by 1000 for `setTimeout`, which
 * overflows past 2^31-1 ms (about 24.8 days) and then fires after about 1 ms, so a huge value would
 * silently mean "time out immediately". 0 still means "off" where a key allows it.
 */
export const MAX_TIMEOUT_S = 86_400;

export function optNumber(
  t: Table,
  prefix: string,
  k: string,
  o: { integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) fail(`${prefix}.${k}`, `must be a number, got ${describeType(v)}.`);
  if (o.integer && !Number.isInteger(n)) fail(`${prefix}.${k}`, "must be a whole number.");
  if (o.min !== undefined && n < o.min) {
    fail(`${prefix}.${k}`, o.min > 0 ? `must be at least ${o.min}.` : "must not be negative.");
  }
  if (o.max !== undefined && n > o.max) fail(`${prefix}.${k}`, `must be at most ${o.max}.`);
  return n;
}

export function optEnum<T extends string>(t: Table, prefix: string, k: string, allowed: readonly T[]): T | undefined {
  const v = optString(t, prefix, k);
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) fail(`${prefix}.${k}`, `must be one of: ${allowed.join(", ")}.`);
  return v as T;
}

export function optStrings(t: Table, prefix: string, k: string): string[] | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(`${prefix}.${k}`, "must be an array of strings.");
  return [...(v as string[])];
}

export function stringTable(t: Table, prefix: string, k: string): Record<string, string> | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (!isTable(v)) fail(`${prefix}.${k}`, "must be a table of string values.");
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(v)) {
    if (typeof value !== "string") fail(`${prefix}.${k}.${name}`, "must be a string.");
    out[name] = value;
  }
  return out;
}

export function positive(t: Table, prefix: string, k: string): number | undefined {
  const n = optNumber(t, prefix, k, { min: 0 });
  if (n !== undefined && n <= 0) fail(`${prefix}.${k}`, "must be greater than 0.");
  return n;
}

export { isEnvVarName };
