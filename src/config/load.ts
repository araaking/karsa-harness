// Reads, validates and writes `config.toml`. The config stores the NAME of the environment
// variable that holds the API key, never the key itself.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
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
  /** Ordered fallbacks (`[[llm.fallback]]`): tried when the primary fails before answering. */
  fallbacks?: LlmFallbackConfig[];
}

export interface LlmFallbackConfig {
  provider: LlmProviderName;
  model: string;
  baseUrl?: string;
  /** Defaults to the primary's `api_key_env` when absent. */
  apiKeyEnv?: string;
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

export const MODES = ["minimal", "standard", "parallel"] as const;
export type SessionModeName = (typeof MODES)[number];

export const PERMISSION_MODES = ["strict", "ask", "auto-edit", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** How a role's (subagent, review, compaction) LLM client gets its fallback chain: the main chain, or none. */
export const FALLBACK_POLICIES = ["inherit", "none"] as const;
export type FallbackPolicy = (typeof FALLBACK_POLICIES)[number];

export const LOOP_GUARD_MODES = ["advisory", "strict"] as const;
export type LoopGuardMode = (typeof LOOP_GUARD_MODES)[number];

export interface CompactionConfig {
  enabled: boolean;
  thresholdFraction: number;
  keepRecent: number;
  /**
   * Token budget of the verbatim tail kept by compaction. Takes precedence over `keepRecent`
   * (a message count) when set. Absent = count-based, as before.
   */
  keepRecentTokens?: number;
  /** Model for the summarizer (a cheaper one); absent uses the main model. */
  model?: string;
  /** Fallback chain of the summarizer client. Absent = `inherit`. */
  fallback?: FallbackPolicy;
  /** Prune old tool output from the outgoing request (never from the history). Default true. */
  prune?: boolean;
  /** Structured LLM summarization when compaction triggers. Default true; false = deterministic only. */
  llmSummary?: boolean;
}

export interface ModeConfig {
  default: SessionModeName;
}

export interface UiConfig {
  /** Stream the model's thinking/reasoning to the terminal (and ACP thought chunks). */
  showThinking: boolean;
}

export interface SubagentConfig {
  enabled: boolean;
  /** Model override for sub-agents; absent uses the main model. */
  model?: string;
  /** Fallback chain of sub-agent clients. Absent = `inherit` (the main chain); `none` disables it. */
  fallback?: FallbackPolicy;
  maxTurns: number;
}

export interface TelegramConfig {
  /** Name of the env var holding the bot token. */
  tokenEnv?: string;
  /** Chat ids allowed to talk to the bot; empty denies everyone. */
  allowedChatIds: number[];
  /**
   * User ids allowed to talk in GROUP chats. A whitelisted group otherwise trusts every member,
   * so groups require the sender to be listed here (private chats are their own user already).
   */
  allowedUserIds?: number[];
  /** Working directory of Telegram sessions. */
  cwd?: string;
}

export interface Config {
  llm: LlmConfig;
  limits: { maxTurns: number; maxCostUsd?: number; parallelTools?: boolean; loopGuard?: LoopGuardMode };
  bash: { shell?: string; timeoutS: number; maxTimeoutS: number; envPassthrough: string[] };
  memory: {
    provider: string;
    /** Every `[memory.<name>]` table, opaque to this module; the CLI hands the active one to its provider. */
    settings: Record<string, Record<string, unknown>>;
  };
  permissions: { rules: ConfigRule[]; defaultMode?: PermissionMode };
  pricing: Record<string, PriceEntry>;
  skills: SkillsConfig;
  review: ReviewConfig;
  /** Absent unless a `[compaction]` table is present; runtime defaults apply. */
  compaction?: CompactionConfig;
  /** Absent unless a `[mode]` table is present; the runtime default is `standard`. */
  mode?: ModeConfig;
  /** Absent unless a `[ui]` table is present; thinking stays hidden by default. */
  ui?: UiConfig;
  /** Absent unless a `[subagent]` table is present; runtime defaults apply. */
  subagent?: SubagentConfig;
  /** Absent unless a `[telegram]` table is present (used by `karsa telegram`). */
  telegram?: TelegramConfig;
  /** Absent unless a `[verify]` table with a command is present: post-edit verify reflect-loop. */
  verify?: VerifyConfig;
  /** Absent unless an `[mcp]` table is present. */
  mcp?: McpConfig;
}

export const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: McpTransport;
  enabled?: boolean;
  timeoutS?: number;
}

export interface McpConfig {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
}

export interface VerifyConfig {
  /** Shell command run after each successful write/edit; its output is appended to the tool result. */
  command?: string;
  /** Seconds before the verify command is killed. Default 120. */
  timeoutS?: number;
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
  /** Fallback chain of the review client when it uses the main provider. Absent = `inherit`; `none` disables it. */
  fallback?: FallbackPolicy;
  /** Model override for review agents; absent uses the main model. */
  model?: string;
  provider?: LlmProviderName;
  baseUrl?: string;
  /** Name of the env var holding the review provider's API key. */
  apiKeyEnv?: string;
  contextWindow?: number;
  /** Skill reviews between curator (consolidation) runs; absent uses the runtime default. */
  curatorInterval?: number;
}

export const DEFAULT_SKILLS: SkillsConfig = { enabled: true };
export const DEFAULT_COMPACTION: CompactionConfig = { enabled: true, thresholdFraction: 0.85, keepRecent: 20, llmSummary: true };
export const DEFAULT_MODE: ModeConfig = { default: "standard" };
export const DEFAULT_UI: UiConfig = { showThinking: false };
export const DEFAULT_SUBAGENT: SubagentConfig = { enabled: true, maxTurns: 10 };
/** Skill reviews between curator runs when `[review] curator_interval` is absent. */
export const DEFAULT_CURATOR_INTERVAL = 5;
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

/**
 * Upper bound (24 h) for every `*_timeout_s`. The harness multiplies by 1000 for `setTimeout`, which
 * overflows past 2^31-1 ms (about 24.8 days) and then fires after about 1 ms, so a huge value would
 * silently mean "time out immediately". 0 still means "off" where a key allows it.
 */
export const MAX_TIMEOUT_S = 86_400;

function optNumber(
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
    "fallback",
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
  const connectTimeoutS = optNumber(t, "llm", "connect_timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (connectTimeoutS !== undefined) out.connectTimeoutS = connectTimeoutS;
  const idleTimeoutS = optNumber(t, "llm", "idle_timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (idleTimeoutS !== undefined) out.idleTimeoutS = idleTimeoutS;

  // [[llm.fallback]] entries: same validation as the primary, minus the tuning knobs.
  const rawFallbacks = t.fallback;
  if (rawFallbacks !== undefined) {
    if (!Array.isArray(rawFallbacks)) fail("llm.fallback", "must be an array of tables ([[llm.fallback]]).");
    const fallbacks: LlmFallbackConfig[] = [];
    for (const [i, entry] of (rawFallbacks as unknown[]).entries()) {
      const sec = `llm.fallback.${i}`;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) fail(sec, "must be a table.");
      const ft = entry as Table;
      rejectUnknown(ft, sec, ["provider", "model", "base_url", "api_key_env"]);
      const fProvider = optEnum(ft, sec, "provider", LLM_PROVIDERS);
      if (fProvider === undefined) fail(`${sec}.provider`, `is required (one of: ${LLM_PROVIDERS.join(", ")}).`);
      const fModel = reqString(ft, sec, "model");
      let fBase = optString(ft, sec, "base_url");
      if (fBase !== undefined && fBase.trim() === "") fBase = undefined;
      if (fProvider === "openai-compat" && fBase === undefined) fail(`${sec}.base_url`, 'is required when provider is "openai-compat".');
      if (fBase !== undefined) {
        let url: URL | undefined;
        try {
          url = new URL(fBase);
        } catch {
          url = undefined;
        }
        if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) fail(`${sec}.base_url`, "must be an http:// or https:// URL.");
      }
      const fKey = optString(ft, sec, "api_key_env");
      if (fKey !== undefined && fKey !== "" && !isEnvVarName(fKey)) {
        fail(`${sec}.api_key_env`, "must be the NAME of an environment variable, not the key itself.");
      }
      if (fProvider === "anthropic" && (fKey === undefined || fKey === "")) {
        fail(`${sec}.api_key_env`, 'is required when provider is "anthropic".');
      }
      if (fKey === undefined && (fProvider !== provider || (fBase !== undefined && fBase !== baseUrl))) {
        fail(
          `${sec}.api_key_env`,
          "is required when a fallback targets a different provider or base_url (set \"\" for no key).",
        );
      }
      fallbacks.push({
        provider: fProvider,
        model: fModel,
        ...(fBase !== undefined ? { baseUrl: fBase } : {}),
        ...(fKey !== undefined ? { apiKeyEnv: fKey } : {}),
      });
    }
    if (fallbacks.length > 0) out.fallbacks = fallbacks;
  }
  return out;
}

function parseLimits(root: Table): Config["limits"] {
  const t = section(root, "limits");
  rejectUnknown(t, "limits", ["max_turns", "max_cost_usd", "parallel_tools", "loop_guard"]);
  const maxTurns = optNumber(t, "limits", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_MAX_TURNS;
  const maxCostUsd = optNumber(t, "limits", "max_cost_usd", { min: 0 });
  if (maxCostUsd !== undefined && maxCostUsd <= 0) fail("limits.max_cost_usd", "must be greater than 0.");
  const parallelTools = optBool(t, "limits", "parallel_tools");
  const loopGuard = optEnum(t, "limits", "loop_guard", LOOP_GUARD_MODES);
  return {
    maxTurns,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(parallelTools !== undefined ? { parallelTools } : {}),
    ...(loopGuard !== undefined ? { loopGuard } : {}),
  };
}

function parseBash(root: Table): Config["bash"] {
  const t = section(root, "bash");
  rejectUnknown(t, "bash", ["shell", "timeout_s", "max_timeout_s", "env_passthrough"]);
  const shell = optString(t, "bash", "shell");
  const timeoutS = optNumber(t, "bash", "timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_TIMEOUT_S;
  const maxTimeoutS = optNumber(t, "bash", "max_timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_MAX_TIMEOUT_S;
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
  rejectUnknown(t, "permissions", ["rules", "default_mode"]);
  const defaultMode = optEnum(t, "permissions", "default_mode", PERMISSION_MODES);
  const raw = t.rules;
  if (raw === undefined) return { rules: [], ...(defaultMode !== undefined ? { defaultMode } : {}) };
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
  return { rules, ...(defaultMode !== undefined ? { defaultMode } : {}) };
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

function parseReview(root: Table, mainProvider: string): ReviewConfig {
  const t = section(root, "review");
  rejectUnknown(t, "review", [
    "enabled",
    "memory_interval",
    "skill_interval",
    "max_iterations",
    "on_exit",
    "exit_timeout_s",
    "model",
    "provider",
    "base_url",
    "api_key_env",
    "context_window",
    "curator_interval",
    "fallback",
  ]);
  const d = DEFAULT_REVIEW;
  const out: ReviewConfig = {
    enabled: optBool(t, "review", "enabled") ?? d.enabled,
    memoryInterval: optNumber(t, "review", "memory_interval", { integer: true, min: 0 }) ?? d.memoryInterval,
    skillInterval: optNumber(t, "review", "skill_interval", { integer: true, min: 0 }) ?? d.skillInterval,
    maxIterations: optNumber(t, "review", "max_iterations", { integer: true, min: 1 }) ?? d.maxIterations,
    onExit: optBool(t, "review", "on_exit") ?? d.onExit,
    exitTimeoutS: optNumber(t, "review", "exit_timeout_s", { min: 0, max: MAX_TIMEOUT_S }) ?? d.exitTimeoutS,
  };
  const model = optString(t, "review", "model");
  if (model !== undefined) {
    if (model.trim() === "") fail("review.model", "must not be empty.");
    out.model = model;
  }
  const provider = optEnum(t, "review", "provider", LLM_PROVIDERS);
  if (provider !== undefined) out.provider = provider;
  const baseUrl = optString(t, "review", "base_url");
  if (baseUrl !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(baseUrl);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
      fail("review.base_url", "must be an http:// or https:// URL.");
    }
    out.baseUrl = baseUrl;
  }
  const apiKeyEnv = optString(t, "review", "api_key_env");
  if (apiKeyEnv !== undefined) {
    if (apiKeyEnv !== "" && !isEnvVarName(apiKeyEnv)) {
      fail("review.api_key_env", "must be the NAME of an environment variable, not the key itself.");
    }
    out.apiKeyEnv = apiKeyEnv;
  }
  // Switching the review provider without naming its key env would send the MAIN provider's key
  // to a different provider's endpoint. Refuse the combination instead of misconfiguring quietly.
  if (provider !== undefined && provider !== mainProvider && apiKeyEnv === undefined) {
    fail("review.api_key_env", "is required when review.provider differs from llm.provider (the main key must never be sent to another provider).");
  }
  const contextWindow = optNumber(t, "review", "context_window", { integer: true, min: 1 });
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const curatorInterval = optNumber(t, "review", "curator_interval", { integer: true, min: 0 });
  if (curatorInterval !== undefined) out.curatorInterval = curatorInterval;
  const fallback = optEnum(t, "review", "fallback", FALLBACK_POLICIES);
  if (fallback !== undefined) out.fallback = fallback;
  return out;
}

function parseCompaction(root: Table): CompactionConfig | undefined {
  if (root.compaction === undefined) return undefined;
  const t = section(root, "compaction");
  rejectUnknown(t, "compaction", ["enabled", "threshold_fraction", "keep_recent", "llm", "keep_recent_tokens", "model", "fallback", "prune"]);
  const threshold = optNumber(t, "compaction", "threshold_fraction", { min: 0 });
  if (threshold !== undefined && (threshold <= 0 || threshold > 1)) {
    fail("compaction.threshold_fraction", "must be greater than 0 and at most 1.");
  }
  const out: CompactionConfig = {
    enabled: optBool(t, "compaction", "enabled") ?? DEFAULT_COMPACTION.enabled,
    thresholdFraction: threshold ?? DEFAULT_COMPACTION.thresholdFraction,
    keepRecent: optNumber(t, "compaction", "keep_recent", { integer: true, min: 1 }) ?? DEFAULT_COMPACTION.keepRecent,
  };
  const llm = optBool(t, "compaction", "llm");
  if (llm !== undefined) out.llmSummary = llm;
  const keepTokens = optNumber(t, "compaction", "keep_recent_tokens", { integer: true, min: 1 });
  if (keepTokens !== undefined) out.keepRecentTokens = keepTokens;
  const model = optString(t, "compaction", "model");
  if (model !== undefined) {
    if (model.trim() === "") fail("compaction.model", "must not be empty.");
    out.model = model;
  }
  const fallback = optEnum(t, "compaction", "fallback", FALLBACK_POLICIES);
  if (fallback !== undefined) out.fallback = fallback;
  const prune = optBool(t, "compaction", "prune");
  if (prune !== undefined) out.prune = prune;
  return out;
}

function parseMode(root: Table): ModeConfig | undefined {
  if (root.mode === undefined) return undefined;
  const t = section(root, "mode");
  rejectUnknown(t, "mode", ["default"]);
  return { default: optEnum(t, "mode", "default", MODES) ?? DEFAULT_MODE.default };
}

function parseUi(root: Table): UiConfig | undefined {
  if (root.ui === undefined) return undefined;
  const t = section(root, "ui");
  rejectUnknown(t, "ui", ["show_thinking"]);
  return { showThinking: optBool(t, "ui", "show_thinking") ?? DEFAULT_UI.showThinking };
}

function parseSubagent(root: Table): SubagentConfig | undefined {
  if (root.subagent === undefined) return undefined;
  const t = section(root, "subagent");
  rejectUnknown(t, "subagent", ["enabled", "model", "max_turns", "fallback"]);
  const model = optString(t, "subagent", "model");
  if (model !== undefined && model.trim() === "") fail("subagent.model", "must not be empty.");
  const subFallback = optEnum(t, "subagent", "fallback", FALLBACK_POLICIES);
  return {
    enabled: optBool(t, "subagent", "enabled") ?? DEFAULT_SUBAGENT.enabled,
    ...(model !== undefined ? { model } : {}),
    ...(subFallback !== undefined ? { fallback: subFallback } : {}),
    maxTurns: optNumber(t, "subagent", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_SUBAGENT.maxTurns,
  };
}

function parseTelegram(root: Table): TelegramConfig | undefined {
  if (root.telegram === undefined) return undefined;
  const t = section(root, "telegram");
  rejectUnknown(t, "telegram", ["token_env", "allowed_chat_ids", "allowed_user_ids", "cwd"]);
  const tokenEnv = optString(t, "telegram", "token_env");
  if (tokenEnv !== undefined) {
    if (tokenEnv.trim() === "") fail("telegram.token_env", "must not be empty (omit it to use the default TELEGRAM_BOT_TOKEN).");
    if (!isEnvVarName(tokenEnv)) {
      fail("telegram.token_env", "must be the NAME of an environment variable, not the token itself.");
    }
  }
  const intList = (key: string): number[] => {
    const raw = t[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "number" || !Number.isInteger(x))) {
      fail(`telegram.${key}`, "must be an array of integers.");
    }
    return [...(raw as number[])];
  };
  const allowedChatIds = intList("allowed_chat_ids");
  const allowedUserIds = intList("allowed_user_ids");
  const cwd = optString(t, "telegram", "cwd");
  if (cwd !== undefined && cwd.trim() === "") fail("telegram.cwd", "must not be empty.");
  return {
    allowedChatIds,
    ...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function parseVerify(root: Table): VerifyConfig | undefined {
  if (root.verify === undefined) return undefined;
  const t = section(root, "verify");
  rejectUnknown(t, "verify", ["command", "timeout_s"]);
  const command = optString(t, "verify", "command");
  if (command !== undefined && command.trim() === "") fail("verify.command", "must not be empty (omit the table to disable).");
  const timeoutS = optNumber(t, "verify", "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (timeoutS !== undefined && timeoutS <= 0) fail("verify.timeout_s", "must be greater than 0.");
  return {
    ...(command !== undefined ? { command } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
  };
}

function parseMcpServer(t: Table, sec: string): McpServerConfig {
  rejectUnknown(t, sec, ["command", "args", "env", "url", "transport", "enabled", "timeout_s"]);
  const command = optString(t, sec, "command");
  const url = optString(t, sec, "url");
  const transport = optEnum(t, sec, "transport", MCP_TRANSPORTS);
  const enabled = optBool(t, sec, "enabled");
  const timeoutS = optNumber(t, sec, "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (timeoutS !== undefined && timeoutS <= 0) fail(`${sec}.timeout_s`, "must be greater than 0.");
  if (command !== undefined && command.trim() === "") fail(`${sec}.command`, "must not be empty.");
  if (url !== undefined && url.trim() === "") fail(`${sec}.url`, "must not be empty.");
  if (command !== undefined && url !== undefined) fail(sec, "must specify either command or url, not both.");
  if (command === undefined && url === undefined) fail(sec, "must specify either command (stdio) or url (http/sse).");
  if (command !== undefined && transport !== undefined && transport !== "stdio") {
    fail(`${sec}.transport`, 'must be "stdio" when command is set.');
  }
  if (url !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      fail(`${sec}.url`, "must be an http:// or https:// URL.");
    }
    if (transport === "stdio") fail(`${sec}.transport`, 'must be "http" or "sse" when url is set.');
  }
  let args: string[] | undefined;
  if (t.args !== undefined) {
    if (!Array.isArray(t.args) || t.args.some((x) => typeof x !== "string")) fail(`${sec}.args`, "must be an array of strings.");
    args = [...(t.args as string[])];
  }
  let env: Record<string, string> | undefined;
  if (t.env !== undefined) {
    if (!isTable(t.env)) fail(`${sec}.env`, "must be a table of string values.");
    env = {};
    for (const [k, v] of Object.entries(t.env)) {
      if (typeof v !== "string") fail(`${sec}.env.${k}`, "must be a string.");
      env[k] = v;
    }
  }
  return {
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
  };
}

function parseMcp(root: Table): McpConfig | undefined {
  if (root.mcp === undefined) return undefined;
  const t = section(root, "mcp");
  rejectUnknown(t, "mcp", ["enabled", "servers"]);
  const enabled = optBool(t, "mcp", "enabled") ?? true;
  const servers: Record<string, McpServerConfig> = {};
  if (t.servers !== undefined) {
    if (!isTable(t.servers)) fail("mcp.servers", "must be a table of [mcp.servers.<name>] tables.");
    for (const [name, v] of Object.entries(t.servers)) {
      if (!isTable(v)) fail(`mcp.servers.${name}`, "must be a table.");
      servers[name] = parseMcpServer(v, `mcp.servers.${name}`);
    }
  }
  return { enabled, servers };
}

/** Parses a standalone `.agents/mcp.toml` file (same `[mcp]` / `[mcp.servers.<name>]` shape). */
export function parseMcpFile(text: string): McpConfig {
  let root: Table;
  try {
    root = parse(text) as Table;
  } catch (e) {
    throw new ConfigError(`MCP config is not valid TOML: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`);
  }
  rejectUnknown(root, "(top level)", ["mcp"]);
  return parseMcp(root) ?? { enabled: true, servers: {} };
}

/** Parses and validates config text; applies defaults. Throws `ConfigError` naming the offending key. */
export function parseConfig(text: string, options: ParseOptions): Config {
  let root: Table;
  try {
    root = parse(text) as Table;
  } catch (e) {
    throw new ConfigError(`Config is not valid TOML: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`);
  }
  rejectUnknown(root, "(top level)", [
    "llm",
    "limits",
    "bash",
    "memory",
    "permissions",
    "pricing",
    "skills",
    "review",
    "compaction",
    "mode",
    "ui",
    "subagent",
    "telegram",
    "verify",
    "mcp",
  ]);
  const compaction = parseCompaction(root);
  const mode = parseMode(root);
  const ui = parseUi(root);
  const subagent = parseSubagent(root);
  const telegram = parseTelegram(root);
  const verify = parseVerify(root);
  const mcp = parseMcp(root);
  const llm = parseLlm(root);
  return {
    llm,
    limits: parseLimits(root),
    bash: parseBash(root),
    memory: parseMemory(root, options.defaultMemoryProvider),
    permissions: parsePermissions(root),
    pricing: parsePricing(root),
    skills: parseSkills(root),
    review: parseReview(root, llm.provider),
    ...(compaction ? { compaction } : {}),
    ...(mode ? { mode } : {}),
    ...(ui ? { ui } : {}),
    ...(subagent ? { subagent } : {}),
    ...(telegram ? { telegram } : {}),
    ...(verify ? { verify } : {}),
    ...(mcp ? { mcp } : {}),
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
  if (llm.fallbacks !== undefined && llm.fallbacks.length > 0) {
    llmTable.fallback = llm.fallbacks.map((f) => {
      const entry: Table = { provider: f.provider, model: f.model };
      if (f.baseUrl !== undefined) entry.base_url = f.baseUrl;
      if (f.apiKeyEnv !== undefined) entry.api_key_env = f.apiKeyEnv;
      return entry;
    });
  }

  const limits: Table = { max_turns: config.limits.maxTurns };
  if (config.limits.maxCostUsd !== undefined) limits.max_cost_usd = config.limits.maxCostUsd;
  if (config.limits.parallelTools !== undefined) limits.parallel_tools = config.limits.parallelTools;
  if (config.limits.loopGuard !== undefined) limits.loop_guard = config.limits.loopGuard;

  const bash: Table = {};
  if (config.bash.shell !== undefined) bash.shell = config.bash.shell;
  bash.timeout_s = config.bash.timeoutS;
  bash.max_timeout_s = config.bash.maxTimeoutS;
  bash.env_passthrough = config.bash.envPassthrough;

  const memory: Table = { provider: config.memory.provider };
  for (const [name, settings] of Object.entries(config.memory.settings)) memory[name] = settings;

  const out: Table = { llm: llmTable, limits, bash, memory };
  const hasDefaultMode = config.permissions.defaultMode !== undefined && config.permissions.defaultMode !== "ask";
  if (config.permissions.rules.length > 0 || hasDefaultMode) {
    const perm: Table = {};
    if (hasDefaultMode) perm.default_mode = config.permissions.defaultMode;
    if (config.permissions.rules.length > 0) perm.rules = config.permissions.rules.map((r) => ({ ...r }));
    out.permissions = perm;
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
  if (r.model !== undefined) review.model = r.model;
  if (r.provider !== undefined) review.provider = r.provider;
  if (r.baseUrl !== undefined) review.base_url = r.baseUrl;
  if (r.apiKeyEnv !== undefined) review.api_key_env = r.apiKeyEnv;
  if (r.contextWindow !== undefined) review.context_window = r.contextWindow;
  if (r.curatorInterval !== undefined) review.curator_interval = r.curatorInterval;
  if (r.fallback !== undefined) review.fallback = r.fallback;
  if (Object.keys(review).length > 0) out.review = review;
  // Optional sections: written (possibly empty) whenever the object is present, so a config
  // that carries one round-trips; absent stays absent.
  if (config.compaction !== undefined) {
    const c = config.compaction;
    const t: Table = {};
    if (c.enabled !== DEFAULT_COMPACTION.enabled) t.enabled = c.enabled;
    if (c.thresholdFraction !== DEFAULT_COMPACTION.thresholdFraction) t.threshold_fraction = c.thresholdFraction;
    if (c.keepRecent !== DEFAULT_COMPACTION.keepRecent) t.keep_recent = c.keepRecent;
    if (c.llmSummary === false) t.llm = false;
    if (c.keepRecentTokens !== undefined) t.keep_recent_tokens = c.keepRecentTokens;
    if (c.model !== undefined) t.model = c.model;
    if (c.fallback !== undefined) t.fallback = c.fallback;
    if (c.prune !== undefined) t.prune = c.prune;
    out.compaction = t;
  }
  if (config.mode !== undefined) {
    const t: Table = {};
    if (config.mode.default !== DEFAULT_MODE.default) t.default = config.mode.default;
    out.mode = t;
  }
  if (config.ui !== undefined) {
    const t: Table = {};
    if (config.ui.showThinking !== DEFAULT_UI.showThinking) t.show_thinking = config.ui.showThinking;
    out.ui = t;
  }
  if (config.subagent !== undefined) {
    const s = config.subagent;
    const t: Table = {};
    if (s.enabled !== DEFAULT_SUBAGENT.enabled) t.enabled = s.enabled;
    if (s.model !== undefined) t.model = s.model;
    if (s.fallback !== undefined) t.fallback = s.fallback;
    if (s.maxTurns !== DEFAULT_SUBAGENT.maxTurns) t.max_turns = s.maxTurns;
    out.subagent = t;
  }
  if (config.telegram !== undefined) {
    const t: Table = {};
    if (config.telegram.tokenEnv !== undefined) t.token_env = config.telegram.tokenEnv;
    if (config.telegram.allowedChatIds.length > 0) t.allowed_chat_ids = config.telegram.allowedChatIds;
    if (config.telegram.allowedUserIds !== undefined && config.telegram.allowedUserIds.length > 0) {
      t.allowed_user_ids = config.telegram.allowedUserIds;
    }
    if (config.telegram.cwd !== undefined) t.cwd = config.telegram.cwd;
    out.telegram = t;
  }
  if (config.verify !== undefined) {
    const t: Table = {};
    if (config.verify.command !== undefined) t.command = config.verify.command;
    if (config.verify.timeoutS !== undefined) t.timeout_s = config.verify.timeoutS;
    out.verify = t;
  }
  if (config.mcp !== undefined) {
    const t: Table = { enabled: config.mcp.enabled };
    const servers: Table = {};
    for (const [name, s] of Object.entries(config.mcp.servers)) {
      const entry: Table = {};
      if (s.command !== undefined) entry.command = s.command;
      if (s.args !== undefined) entry.args = s.args;
      if (s.env !== undefined) entry.env = s.env;
      if (s.url !== undefined) entry.url = s.url;
      if (s.transport !== undefined) entry.transport = s.transport;
      if (s.enabled !== undefined) entry.enabled = s.enabled;
      if (s.timeoutS !== undefined) entry.timeout_s = s.timeoutS;
      servers[name] = entry;
    }
    if (Object.keys(servers).length > 0) t.servers = servers;
    out.mcp = t;
  }
  return out;
}

export function stringifyConfig(config: Config): string {
  return `${stringify(toToml(config))}\n`;
}

/**
 * Writes `text` to `path` through a temp file and a rename (a crash never leaves a half-written
 * file), with owner-only permissions (0600) on POSIX. The mode is a no-op on Windows.
 */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, text, process.platform === "win32" ? "utf8" : { encoding: "utf8", mode: 0o600 });
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Writes the config (creating the folder). The file holds names of env vars, never keys. */
export async function writeConfig(path: string, config: Config): Promise<void> {
  await writeFileAtomic(path, stringifyConfig(config));
}
