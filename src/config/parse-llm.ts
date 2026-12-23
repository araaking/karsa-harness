// Parses the tables that choose and limit models: `[llm]`, `[review]`, `[compaction]`, `[subagent]`.

import { isEnvVarName } from "../shared/env-name";
import { isLoopbackHost } from "../shared/loopback";
import {
  LLM_PROVIDERS,
  MAX_TOKENS_PARAMS,
  EFFORTS,
  type LlmConfig,
  type LlmFallbackConfig,
  FALLBACK_POLICIES,
  type CompactionConfig,
  type Config,
  type SubagentConfig,
  type ReviewConfig,
  DEFAULT_COMPACTION,
  DEFAULT_SUBAGENT,
  DEFAULT_REVIEW,
} from "./schema";
import {
  type Table,
  fail,
  section,
  rejectUnknown,
  optString,
  reqString,
  optBool,
  MAX_TIMEOUT_S,
  optNumber,
  optEnum,
} from "./toml";

/**
 * `http://` to another machine sends the API key and the whole conversation unencrypted. Not an error
 * (local networks and test servers exist), so the front ends say it once. The host only is named: a URL
 * can carry credentials.
 */
export function cleartextWarning(baseUrl: string | undefined): string | undefined {
  if (baseUrl === undefined || !URL.canParse(baseUrl)) return undefined;
  const { protocol, hostname, host } = new URL(baseUrl);
  if (protocol !== "http:" || isLoopbackHost(hostname)) return undefined;
  return `${host} is reached over plain http://, so the API key and everything you send travel unencrypted. Use https:// unless you trust that network.`;
}

/** One warning per distinct cleartext host among the base URLs the config names. */
export function cleartextWarnings(config: Pick<Config, "llm" | "review">): string[] {
  const urls = [config.llm.baseUrl, ...(config.llm.fallbacks ?? []).map((f) => f.baseUrl), config.review.baseUrl];
  return [...new Set(urls.flatMap((url) => cleartextWarning(url) ?? []))];
}

/**
 * One warning per section that names a key variable of its own but takes `[llm]`'s base URL: whoever
 * changes `llm.base_url` also changes where that key is sent. `karsa setup` pins such sections itself,
 * so this is for hand-edited files.
 */
export function inheritedKeyWarnings(config: Pick<Config, "llm" | "review">): string[] {
  const { llm, review } = config;
  if (llm.baseUrl === undefined || !URL.canParse(llm.baseUrl)) return [];
  const { host } = new URL(llm.baseUrl);
  const sections = [
    // A review that is off sends nothing.
    ...(review.enabled ? [{ ...review, name: "[review]" }] : []),
    ...(llm.fallbacks ?? []).map((f, i) => ({ ...f, name: `[[llm.fallback]] #${i + 1}` })),
  ];
  return sections.flatMap(({ name, provider = llm.provider, baseUrl, apiKeyEnv }) => {
    if (baseUrl !== undefined || provider !== llm.provider || !apiKeyEnv || apiKeyEnv === llm.apiKeyEnv) return [];
    return [`${name} names its own key variable (${apiKeyEnv}) but no base_url, so that key is sent to ${host}, taken from [llm]. Set base_url in ${name} to say where it goes.`];
  });
}

export function parseLlm(root: Table): LlmConfig {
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
      rejectUnknown(ft, sec, ["provider", "model", "base_url", "api_key_env", "max_tokens", "max_tokens_param", "effort"]);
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
      const fMaxTokens = optNumber(ft, sec, "max_tokens", { integer: true, min: 1 });
      const fMaxTokensParam = optEnum(ft, sec, "max_tokens_param", MAX_TOKENS_PARAMS);
      const fEffort = optEnum(ft, sec, "effort", EFFORTS);
      fallbacks.push({
        provider: fProvider,
        model: fModel,
        ...(fBase !== undefined ? { baseUrl: fBase } : {}),
        ...(fKey !== undefined ? { apiKeyEnv: fKey } : {}),
        ...(fMaxTokens !== undefined ? { maxTokens: fMaxTokens } : {}),
        ...(fMaxTokensParam !== undefined ? { maxTokensParam: fMaxTokensParam } : {}),
        ...(fEffort !== undefined ? { effort: fEffort } : {}),
      });
    }
    if (fallbacks.length > 0) out.fallbacks = fallbacks;
  }
  return out;
}

export function parseReview(root: Table, main: LlmConfig): ReviewConfig {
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
    "auto_accept_skills",
    "memory_flush",
  ]);
  const d = DEFAULT_REVIEW;
  const out: ReviewConfig = {
    enabled: optBool(t, "review", "enabled") ?? d.enabled,
    memoryInterval: optNumber(t, "review", "memory_interval", { integer: true, min: 0 }) ?? d.memoryInterval,
    skillInterval: optNumber(t, "review", "skill_interval", { integer: true, min: 0 }) ?? d.skillInterval,
    maxIterations: optNumber(t, "review", "max_iterations", { integer: true, min: 1 }) ?? d.maxIterations,
    onExit: optBool(t, "review", "on_exit") ?? d.onExit,
    exitTimeoutS: optNumber(t, "review", "exit_timeout_s", { min: 0, max: MAX_TIMEOUT_S }) ?? d.exitTimeoutS,
    autoAcceptSkills: optBool(t, "review", "auto_accept_skills") ?? d.autoAcceptSkills,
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
  // Another provider or endpoint without its own key variable would receive the MAIN provider's key.
  if (apiKeyEnv === undefined) {
    if (provider !== undefined && provider !== main.provider) {
      fail("review.api_key_env", "is required when review.provider differs from llm.provider (the main key must never be sent to another provider).");
    }
    if (baseUrl !== undefined && baseUrl !== main.baseUrl) {
      fail("review.api_key_env", 'is required when review.base_url differs from llm.base_url (set "" for no key).');
    }
  }
  const contextWindow = optNumber(t, "review", "context_window", { integer: true, min: 1 });
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const curatorInterval = optNumber(t, "review", "curator_interval", { integer: true, min: 0 });
  if (curatorInterval !== undefined) out.curatorInterval = curatorInterval;
  const fallback = optEnum(t, "review", "fallback", FALLBACK_POLICIES);
  if (fallback !== undefined) out.fallback = fallback;
  const memoryFlush = optBool(t, "review", "memory_flush");
  if (memoryFlush !== undefined) out.memoryFlush = memoryFlush;
  return out;
}

export function parseCompaction(root: Table): CompactionConfig | undefined {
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

export function parseSubagent(root: Table): SubagentConfig | undefined {
  if (root.subagent === undefined) return undefined;
  const t = section(root, "subagent");
  rejectUnknown(t, "subagent", [
    "enabled",
    "model",
    "max_turns",
    "fallback",
    "deny_tools",
    "max_result_chars",
    "batch",
    "persist",
    "max_resumes",
    "max_running",
    "max_queued",
    "background",
    "max_wakes",
    "stall_idle_s",
    "stall_tool_s",
    "timeout_s",
    "worktree",
    "btw",
  ]);
  const model = optString(t, "subagent", "model");
  if (model !== undefined && model.trim() === "") fail("subagent.model", "must not be empty.");
  const subFallback = optEnum(t, "subagent", "fallback", FALLBACK_POLICIES);
  const denyTools = Array.isArray(t.deny_tools) && t.deny_tools.every((x) => typeof x === "string")
    ? [...(t.deny_tools as string[])]
    : t.deny_tools !== undefined
      ? fail("subagent.deny_tools", "must be an array of strings.")
      : undefined;
  const maxResultChars = optNumber(t, "subagent", "max_result_chars", { integer: true, min: 0 });
  const batch = optBool(t, "subagent", "batch");
  const persist = optBool(t, "subagent", "persist");
  const maxResumes = optNumber(t, "subagent", "max_resumes", { integer: true, min: 0 });
  const maxRunning = optNumber(t, "subagent", "max_running", { integer: true, min: 1 });
  const maxQueued = optNumber(t, "subagent", "max_queued", { integer: true, min: 0 });
  const background = optBool(t, "subagent", "background");
  const maxWakes = optNumber(t, "subagent", "max_wakes", { integer: true, min: 0 });
  const stallIdleS = optNumber(t, "subagent", "stall_idle_s", { min: 0, max: MAX_TIMEOUT_S });
  const stallToolS = optNumber(t, "subagent", "stall_tool_s", { min: 0, max: MAX_TIMEOUT_S });
  const timeoutS = optNumber(t, "subagent", "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  const worktree = optBool(t, "subagent", "worktree");
  const btw = optBool(t, "subagent", "btw");
  return {
    enabled: optBool(t, "subagent", "enabled") ?? DEFAULT_SUBAGENT.enabled,
    ...(model !== undefined ? { model } : {}),
    ...(subFallback !== undefined ? { fallback: subFallback } : {}),
    maxTurns: optNumber(t, "subagent", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_SUBAGENT.maxTurns,
    ...(denyTools !== undefined ? { denyTools } : {}),
    ...(maxResultChars !== undefined ? { maxResultChars } : {}),
    ...(batch !== undefined ? { batch } : {}),
    ...(persist !== undefined ? { persist } : {}),
    ...(maxResumes !== undefined ? { maxResumes } : {}),
    ...(maxRunning !== undefined ? { maxRunning } : {}),
    ...(maxQueued !== undefined ? { maxQueued } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(maxWakes !== undefined ? { maxWakes } : {}),
    ...(stallIdleS !== undefined ? { stallIdleS } : {}),
    ...(stallToolS !== undefined ? { stallToolS } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(btw !== undefined ? { btw } : {}),
  };
}
