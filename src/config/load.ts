// Reads, validates and writes `config.toml`. The config stores the NAME of the environment
// variable that holds the API key, never the key itself.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse, stringify } from "smol-toml";

export type LlmProviderName = "openai-compat" | "anthropic";
export const LLM_PROVIDERS: readonly LlmProviderName[] = ["openai-compat", "anthropic"];
export const MAX_TOKENS_PARAMS = ["max_tokens", "max_completion_tokens"] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface LlmConfig {
  provider: LlmProviderName;
  model: string;
  /** Required for `openai-compat`; optional for `anthropic`. */
  baseUrl?: string;
  /** Name of the environment variable holding the key. Empty means "no key" (local server). */
  apiKeyEnv: string;
  contextWindow?: number;
  maxTokens?: number;
  maxTokensParam?: (typeof MAX_TOKENS_PARAMS)[number];
  effort?: (typeof EFFORTS)[number];
  autoCache?: boolean;
  eagerInputStreaming?: boolean;
  anthropicVersion?: string;
  /** Seconds to wait for the response headers of one attempt. Default 180 (applied by the adapters); 0 disables. */
  connectTimeoutS?: number;
  /** Longest gap in seconds between two chunks of the response. Default 300 (applied by the adapters); 0 disables. */
  idleTimeoutS?: number;
}

export interface ConfigRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** USD per million tokens. */
export interface PriceEntry {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface Config {
  llm: LlmConfig;
  limits: { maxTurns: number; maxCostUsd?: number };
  bash: { shell?: string; timeoutS: number; maxTimeoutS: number; envPassthrough: string[] };
  memory: {
    provider: string;
    /** Every `[memory.<name>]` table, opaque to this module; the CLI hands the active one to its provider. */
    settings: Record<string, Record<string, unknown>>;
  };
  permissions: { rules: ConfigRule[] };
  pricing: Record<string, PriceEntry>;
  skills: SkillsConfig;
  review: ReviewConfig;
}

export interface SkillsConfig {
  /** Index in the first message, `skill_view` and `skill_manage`. Default true. */
  enabled: boolean;
}

/** Background review ("self-improvement"). An interval of 0 turns that kind off. */
export interface ReviewConfig {
  enabled: boolean;
  /** Review memory after this many user prompts that ended normally. */
  memoryInterval: number;
  /** Review skills after this many tool-calling model calls in prompts that ended normally. */
  skillInterval: number;
  /** Model calls one review may make. */
  maxIterations: number;
  /** One last review when `chat` exits. */
  onExit: boolean;
  /** Seconds `chat` waits for that review (and for one already running) before giving up. */
  exitTimeoutS: number;
}

export const DEFAULT_SKILLS: SkillsConfig = { enabled: true };
export const DEFAULT_REVIEW: ReviewConfig = {
  enabled: true,
  memoryInterval: 10,
  skillInterval: 10,
  maxIterations: 8,
  onExit: true,
  exitTimeoutS: 60,
};

export interface ParseOptions {
  /** Provider used when `[memory] provider` is absent. config knows no providers itself. */
  defaultMemoryProvider: string;
}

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

export const DEFAULT_MAX_TURNS = 50;
export const DEFAULT_TIMEOUT_S = 120;
export const DEFAULT_MAX_TIMEOUT_S = 600;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** True when `value` can be the name of an environment variable. */
export function isEnvVarName(value: string): boolean {
  return ENV_NAME.test(value);
}

type Table = Record<string, unknown>;

function isTable(v: unknown): v is Table {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function describeType(v: unknown): string {
  if (Array.isArray(v)) return "an array";
  if (v instanceof Date) return "a date";
  if (v === null) return "null";
  return `a ${typeof v}`;
}

function fail(key: string, message: string): never {
  throw new ConfigError(`Invalid config: ${key} ${message}`, key);
}

function section(root: Table, name: string): Table {
  const v = root[name];
  if (v === undefined) return {};
  if (!isTable(v)) fail(name, `must be a table, got ${describeType(v)}.`);
  return v;
}

function rejectUnknown(t: Table, prefix: string, allowed: readonly string[]): void {
  for (const k of Object.keys(t)) {
    if (!allowed.includes(k)) fail(`${prefix}.${k}`, `is not a known key. Known keys: ${allowed.join(", ")}.`);
  }
}

function optString(t: Table, prefix: string, k: string): string | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string") fail(`${prefix}.${k}`, `must be a string, got ${describeType(v)}.`);
  return v;
}

function reqString(t: Table, prefix: string, k: string): string {
  const v = optString(t, prefix, k);
  if (v === undefined) fail(`${prefix}.${k}`, "is required.");
  if (v.trim() === "") fail(`${prefix}.${k}`, "must not be empty.");
  return v;
}

function optBool(t: Table, prefix: string, k: string): boolean | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") fail(`${prefix}.${k}`, `must be true or false, got ${describeType(v)}.`);
  return v;
}

function optNumber(t: Table, prefix: string, k: string, o: { integer?: boolean; min?: number } = {}): number | undefined {
  const v = t[k];
  if (v === undefined) return undefined;
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) fail(`${prefix}.${k}`, `must be a number, got ${describeType(v)}.`);
  if (o.integer && !Number.isInteger(n)) fail(`${prefix}.${k}`, "must be a whole number.");
  if (o.min !== undefined && n < o.min) {
    fail(`${prefix}.${k}`, o.min > 0 ? `must be at least ${o.min}.` : "must not be negative.");
  }
  return n;
}

function optEnum<T extends string>(t: Table, prefix: string, k: string, allowed: readonly T[]): T | undefined {
  const v = optString(t, prefix, k);
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) fail(`${prefix}.${k}`, `must be one of: ${allowed.join(", ")}.`);
  return v as T;
}

function parseLlm(root: Table): LlmConfig {
  const t = section(root, "llm");
  if (Object.keys(t).length === 0) fail("llm", "section is missing. Run `karsa setup`.");
  rejectUnknown(t, "llm", [
    "provider",
    "model",
    "base_url",
    "api_key_env",
    "context_window",
    "max_tokens",
    "max_tokens_param",
    "effort",
    "auto_cache",
    "eager_input_streaming",
    "anthropic_version",
    "connect_timeout_s",
    "idle_timeout_s",
  ]);
  const provider = optEnum(t, "llm", "provider", LLM_PROVIDERS);
  if (provider === undefined) fail("llm.provider", `is required (one of: ${LLM_PROVIDERS.join(", ")}).`);
  const model = reqString(t, "llm", "model");

  let baseUrl = optString(t, "llm", "base_url");
  if (baseUrl !== undefined && baseUrl.trim() === "") baseUrl = undefined;
  if (provider === "openai-compat" && baseUrl === undefined) {
    fail("llm.base_url", 'is required when provider is "openai-compat".');
  }
  if (baseUrl !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(baseUrl);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
      fail("llm.base_url", "must be an http:// or https:// URL.");
    }
  }

  // Never echo the value: someone may have pasted the key itself here.
  const apiKeyEnv = optString(t, "llm", "api_key_env") ?? "";
  if (apiKeyEnv !== "" && !isEnvVarName(apiKeyEnv)) {
    fail(
      "llm.api_key_env",
      "must be the NAME of an environment variable (letters, digits and underscores), not the key itself.",
    );
  }
  if (provider === "anthropic" && apiKeyEnv === "") fail("llm.api_key_env", 'is required when provider is "anthropic".');

  const out: LlmConfig = { provider, model, apiKeyEnv };
  if (baseUrl !== undefined) out.baseUrl = baseUrl;
  const contextWindow = optNumber(t, "llm", "context_window", { integer: true, min: 1 });
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxTokens = optNumber(t, "llm", "max_tokens", { integer: true, min: 1 });
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  const maxTokensParam = optEnum(t, "llm", "max_tokens_param", MAX_TOKENS_PARAMS);
  if (maxTokensParam !== undefined) out.maxTokensParam = maxTokensParam;
  const effort = optEnum(t, "llm", "effort", EFFORTS);
  if (effort !== undefined) out.effort = effort;
  const autoCache = optBool(t, "llm", "auto_cache");
  if (autoCache !== undefined) out.autoCache = autoCache;
  const eager = optBool(t, "llm", "eager_input_streaming");
  if (eager !== undefined) out.eagerInputStreaming = eager;
  const version = optString(t, "llm", "anthropic_version");
  if (version !== undefined) {
    if (version.trim() === "") fail("llm.anthropic_version", "must not be empty.");
    out.anthropicVersion = version;
  }
  const connectTimeoutS = optNumber(t, "llm", "connect_timeout_s", { min: 0 });
  if (connectTimeoutS !== undefined) out.connectTimeoutS = connectTimeoutS;
  const idleTimeoutS = optNumber(t, "llm", "idle_timeout_s", { min: 0 });
  if (idleTimeoutS !== undefined) out.idleTimeoutS = idleTimeoutS;
  return out;
}

function parseLimits(root: Table): Config["limits"] {
  const t = section(root, "limits");
  rejectUnknown(t, "limits", ["max_turns", "max_cost_usd"]);
  const maxTurns = optNumber(t, "limits", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_MAX_TURNS;
  const maxCostUsd = optNumber(t, "limits", "max_cost_usd", { min: 0 });
  if (maxCostUsd !== undefined && maxCostUsd <= 0) fail("limits.max_cost_usd", "must be greater than 0.");
  return { maxTurns, ...(maxCostUsd !== undefined ? { maxCostUsd } : {}) };
}

function parseBash(root: Table): Config["bash"] {
  const t = section(root, "bash");
  rejectUnknown(t, "bash", ["shell", "timeout_s", "max_timeout_s", "env_passthrough"]);
  const shell = optString(t, "bash", "shell");
  const timeoutS = optNumber(t, "bash", "timeout_s", { integer: true, min: 1 }) ?? DEFAULT_TIMEOUT_S;
  const maxTimeoutS = optNumber(t, "bash", "max_timeout_s", { integer: true, min: 1 }) ?? DEFAULT_MAX_TIMEOUT_S;
  if (maxTimeoutS < timeoutS) fail("bash.max_timeout_s", "must not be smaller than bash.timeout_s.");
  const raw = t.env_passthrough;
  let envPassthrough: string[] = [];
  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) {
      fail("bash.env_passthrough", "must be an array of strings.");
    }
    envPassthrough = [...(raw as string[])];
  }
  return {
    ...(shell !== undefined && shell.trim() !== "" ? { shell } : {}),
    timeoutS,
    maxTimeoutS,
    envPassthrough,
  };
}

function parseMemory(root: Table, defaultProvider: string): Config["memory"] {
  const t = section(root, "memory");
  let provider = defaultProvider;
  const settings: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(t)) {
    if (k === "provider") {
      provider = reqString(t, "memory", "provider");
    } else if (isTable(v)) {
      settings[k] = v;
    } else {
      fail(`memory.${k}`, "is not a known key; provider settings go in a [memory.<name>] table.");
    }
  }
  return { provider, settings };
}

function parsePermissions(root: Table): Config["permissions"] {
  const t = section(root, "permissions");
  rejectUnknown(t, "permissions", ["rules"]);
  const raw = t.rules;
  if (raw === undefined) return { rules: [] };
  if (!Array.isArray(raw)) fail("permissions.rules", "must be an array of tables ([[permissions.rules]]).");
  const rules: ConfigRule[] = raw.map((r, i) => {
    const key = `permissions.rules[${i}]`;
    if (!isTable(r)) fail(key, "must be a table.");
    rejectUnknown(r, key, ["action", "resource", "effect"]);
    const action = reqString(r, key, "action");
    const resource = reqString(r, key, "resource");
    const effect = optEnum(r, key, "effect", ["allow", "deny", "ask"] as const);
    if (effect === undefined) fail(`${key}.effect`, "is required (allow, deny or ask).");
    return { action, resource, effect };
  });
  return { rules };
}

function parsePricing(root: Table): Config["pricing"] {
  const t = section(root, "pricing");
  const out: Config["pricing"] = {};
  for (const [model, v] of Object.entries(t)) {
    const key = `pricing."${model}"`;
    if (!isTable(v)) fail(key, "must be a table with input and output (USD per million tokens).");
    rejectUnknown(v, key, ["input", "output", "cache_read", "cache_write"]);
    const input = optNumber(v, key, "input", { min: 0 });
    const output = optNumber(v, key, "output", { min: 0 });
    if (input === undefined) fail(`${key}.input`, "is required.");
    if (output === undefined) fail(`${key}.output`, "is required.");
    const cacheRead = optNumber(v, key, "cache_read", { min: 0 });
    const cacheWrite = optNumber(v, key, "cache_write", { min: 0 });
    out[model] = {
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    };
  }
  return out;
}

function parseSkills(root: Table): SkillsConfig {
  const t = section(root, "skills");
  rejectUnknown(t, "skills", ["enabled"]);
  return { enabled: optBool(t, "skills", "enabled") ?? DEFAULT_SKILLS.enabled };
}

function parseReview(root: Table): ReviewConfig {
  const t = section(root, "review");
  rejectUnknown(t, "review", [
    "enabled",
    "memory_interval",
    "skill_interval",
    "max_iterations",
    "on_exit",
    "exit_timeout_s",
  ]);
  const d = DEFAULT_REVIEW;
  return {
    enabled: optBool(t, "review", "enabled") ?? d.enabled,
    memoryInterval: optNumber(t, "review", "memory_interval", { integer: true, min: 0 }) ?? d.memoryInterval,
    skillInterval: optNumber(t, "review", "skill_interval", { integer: true, min: 0 }) ?? d.skillInterval,
    maxIterations: optNumber(t, "review", "max_iterations", { integer: true, min: 1 }) ?? d.maxIterations,
    onExit: optBool(t, "review", "on_exit") ?? d.onExit,
    exitTimeoutS: optNumber(t, "review", "exit_timeout_s", { min: 0 }) ?? d.exitTimeoutS,
  };
}

/** Parses and validates config text; applies defaults. Throws `ConfigError` naming the offending key. */
export function parseConfig(text: string, options: ParseOptions): Config {
  let root: Table;
  try {
    root = parse(text) as Table;
  } catch (e) {
    throw new ConfigError(`Config is not valid TOML: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`);
  }
  rejectUnknown(root, "(top level)", ["llm", "limits", "bash", "memory", "permissions", "pricing", "skills", "review"]);
  return {
    llm: parseLlm(root),
    limits: parseLimits(root),
    bash: parseBash(root),
    memory: parseMemory(root, options.defaultMemoryProvider),
    permissions: parsePermissions(root),
    pricing: parsePricing(root),
    skills: parseSkills(root),
    review: parseReview(root),
  };
}

/** Reads and validates the file. A missing file throws `ConfigNotFoundError`. */
export async function loadConfig(path: string, options: ParseOptions): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigNotFoundError(path);
    throw new ConfigError(`Cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return parseConfig(text, options);
  } catch (e) {
    if (e instanceof ConfigError) throw new ConfigError(`${path}: ${e.message}`, e.key);
    throw e;
  }
}

/** The config as the plain object that is written to TOML (snake_case keys, no undefined values). */
export function toToml(config: Config): Table {
  const { llm } = config;
  const llmTable: Table = { provider: llm.provider, model: llm.model };
  if (llm.baseUrl !== undefined) llmTable.base_url = llm.baseUrl;
  llmTable.api_key_env = llm.apiKeyEnv;
  if (llm.contextWindow !== undefined) llmTable.context_window = llm.contextWindow;
  if (llm.maxTokens !== undefined) llmTable.max_tokens = llm.maxTokens;
  if (llm.maxTokensParam !== undefined) llmTable.max_tokens_param = llm.maxTokensParam;
  if (llm.effort !== undefined) llmTable.effort = llm.effort;
  if (llm.autoCache !== undefined) llmTable.auto_cache = llm.autoCache;
  if (llm.eagerInputStreaming !== undefined) llmTable.eager_input_streaming = llm.eagerInputStreaming;
  if (llm.anthropicVersion !== undefined) llmTable.anthropic_version = llm.anthropicVersion;
  if (llm.connectTimeoutS !== undefined) llmTable.connect_timeout_s = llm.connectTimeoutS;
  if (llm.idleTimeoutS !== undefined) llmTable.idle_timeout_s = llm.idleTimeoutS;

  const limits: Table = { max_turns: config.limits.maxTurns };
  if (config.limits.maxCostUsd !== undefined) limits.max_cost_usd = config.limits.maxCostUsd;

  const bash: Table = {};
  if (config.bash.shell !== undefined) bash.shell = config.bash.shell;
  bash.timeout_s = config.bash.timeoutS;
  bash.max_timeout_s = config.bash.maxTimeoutS;
  bash.env_passthrough = config.bash.envPassthrough;

  const memory: Table = { provider: config.memory.provider };
  for (const [name, settings] of Object.entries(config.memory.settings)) memory[name] = settings;

  const out: Table = { llm: llmTable, limits, bash, memory };
  if (config.permissions.rules.length > 0) {
    out.permissions = { rules: config.permissions.rules.map((r) => ({ ...r })) };
  }
  const pricing: Table = {};
  for (const [model, p] of Object.entries(config.pricing)) {
    const entry: Table = { input: p.input, output: p.output };
    if (p.cacheRead !== undefined) entry.cache_read = p.cacheRead;
    if (p.cacheWrite !== undefined) entry.cache_write = p.cacheWrite;
    pricing[model] = entry;
  }
  if (Object.keys(pricing).length > 0) out.pricing = pricing;
  // Only what differs from the defaults is written, so a fresh config stays short.
  if (config.skills.enabled !== DEFAULT_SKILLS.enabled) out.skills = { enabled: config.skills.enabled };
  const review: Table = {};
  const r = config.review;
  const d = DEFAULT_REVIEW;
  if (r.enabled !== d.enabled) review.enabled = r.enabled;
  if (r.memoryInterval !== d.memoryInterval) review.memory_interval = r.memoryInterval;
  if (r.skillInterval !== d.skillInterval) review.skill_interval = r.skillInterval;
  if (r.maxIterations !== d.maxIterations) review.max_iterations = r.maxIterations;
  if (r.onExit !== d.onExit) review.on_exit = r.onExit;
  if (r.exitTimeoutS !== d.exitTimeoutS) review.exit_timeout_s = r.exitTimeoutS;
  if (Object.keys(review).length > 0) out.review = review;
  return out;
}

export function stringifyConfig(config: Config): string {
  return `${stringify(toToml(config))}\n`;
}

/** Writes the config (creating the folder). The file holds names of env vars, never keys. */
export async function writeConfig(path: string, config: Config): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyConfig(config), "utf8");
}
