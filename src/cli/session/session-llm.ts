// LLM wiring of a session: the primary client with its fallback chain, and per-role variants
// (subagent, review, compaction) that may run on their own model/provider.

import { createHash } from "node:crypto";
import { bindToProvider, createFallbackLlmClient, type FallbackEntry, type LlmClient } from "../../llm";
import type { Config, FallbackPolicy, LlmFallbackConfig } from "../../config";
import type { CliDeps } from "../deps";
import { buildLlmClient } from "./llm";

/**
 * Derives an LLM config for a fallback, subagent, or review variant without leaking the primary
 * provider's `base_url` across providers or the primary model's `context_window` onto another model.
 */
export function buildVariantLlmConfig(
  primary: Config["llm"],
  over: {
    provider?: Config["llm"]["provider"];
    model?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    contextWindow?: number;
    maxTokens?: number;
    maxTokensParam?: Config["llm"]["maxTokensParam"];
    effort?: Config["llm"]["effort"];
  },
): Config["llm"] {
  const provider = over.provider ?? primary.provider;
  const sameProvider = provider === primary.provider;
  const model = over.model ?? primary.model;
  const sameModel = sameProvider && model === primary.model;
  const baseUrl = over.baseUrl !== undefined ? over.baseUrl : sameProvider ? primary.baseUrl : undefined;
  const contextWindow =
    over.contextWindow !== undefined ? over.contextWindow : sameModel ? primary.contextWindow : undefined;
  const maxTokens = over.maxTokens !== undefined ? over.maxTokens : sameModel ? primary.maxTokens : undefined;
  const maxTokensParam =
    over.maxTokensParam !== undefined ? over.maxTokensParam : sameModel ? primary.maxTokensParam : undefined;
  const effort = over.effort !== undefined ? over.effort : sameModel ? primary.effort : undefined;
  const out: Config["llm"] = {
    ...primary,
    provider,
    model,
    ...(over.apiKeyEnv !== undefined ? { apiKeyEnv: over.apiKeyEnv } : {}),
  };
  if (baseUrl !== undefined) out.baseUrl = baseUrl;
  else delete out.baseUrl;
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  else delete out.contextWindow;
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  else delete out.maxTokens;
  if (maxTokensParam !== undefined) out.maxTokensParam = maxTokensParam;
  else delete out.maxTokensParam;
  if (effort !== undefined) out.effort = effort;
  else delete out.effort;
  return out;
}

/** The config a client of one `[[llm.fallback]]` entry is built from. */
export function fallbackLlmConfig(primary: Config["llm"], fb: LlmFallbackConfig): Config["llm"] {
  return buildVariantLlmConfig(primary, {
    provider: fb.provider,
    model: fb.model,
    apiKeyEnv: fb.apiKeyEnv ?? primary.apiKeyEnv,
    ...(fb.baseUrl !== undefined ? { baseUrl: fb.baseUrl } : {}),
    ...(fb.maxTokens !== undefined ? { maxTokens: fb.maxTokens } : {}),
    ...(fb.maxTokensParam !== undefined ? { maxTokensParam: fb.maxTokensParam } : {}),
    ...(fb.effort !== undefined ? { effort: fb.effort } : {}),
  });
}

/** Where a config sends its requests. */
export function llmEndpoint(llm: Config["llm"]): string {
  return (llm.baseUrl ?? (llm.provider === "anthropic" ? "https://api.anthropic.com" : "")).replace(/\/+$/, "");
}

/** Names a provider (adapter, base URL and key variable) without holding any of them: a URL may carry a credential. */
export function providerId(llm: Config["llm"]): string {
  return createHash("sha256").update(`${llm.provider} ${llmEndpoint(llm)} ${llm.apiKeyEnv}`).digest("hex").slice(0, 12);
}

/** The request carries the main model's max_tokens and effort: another model gets its own, or none. */
function withOwnLimits(client: LlmClient, llm: Config["llm"]): LlmClient {
  return {
    stream(request, signal) {
      const { maxTokens: _maxTokens, effort: _effort, ...rest } = request;
      return client.stream(
        {
          ...rest,
          ...(llm.maxTokens !== undefined ? { maxTokens: llm.maxTokens } : {}),
          ...(llm.effort !== undefined ? { effort: llm.effort } : {}),
        },
        signal,
      );
    },
  };
}

export interface LlmChainInputs {
  config: Config;
  deps: Pick<CliDeps, "env" | "createLlmClient">;
  apiKey: string;
  /** Opaque per-session id sent as `x-session-affinity` to Vercel AI Gateway for cache locality. */
  sessionAffinity?: string;
  /** Karsa home directory for opt-in HTTP tracing (`<home>/traces/<sessionId>.jsonl`, F1-14). */
  home?: string;
  /** Session identifier for opt-in HTTP tracing (F1-14). */
  sessionId?: string;
  /** Optional extra redactor chained before built-in secret/value redaction on trace lines. */
  redact?: (text: string) => string;
  onWarning: (message: string) => void;
  /** The history already holds blocks marked with their provider, whatever the config says now. */
  marked?: boolean;
}

export interface LlmChain {
  /** What the main agent calls: the primary client, or the fallback chain around it. */
  llm: LlmClient;
  primary: LlmClient;
  /** Validated fallback entries after the primary (missing env vars already warned once). */
  fallbackEntries: readonly FallbackEntry[];
  /** Wraps a role's own client with the main fallback chain unless `policy === "none"`. `skipProviderId` omits entries on that provider (avoids duplicating a manually selected provider). */
  wrapFallbacks: (client: LlmClient, policy?: FallbackPolicy, skipProviderId?: string) => LlmClient;
  /** Builds one more client (for a role with its own model/provider) through the same seam. */
  buildClient: (llm: Config["llm"], apiKey: string) => LlmClient;
  /**
   * For a client that is sent the session's history: with several providers it gets only what its own
   * provider can read (`bindToProvider`). Else the client itself.
   */
  bind: (client: LlmClient, llm: Config["llm"]) => LlmClient;
}

/** The primary client plus configured fallbacks; a fallback whose key variable is unset is skipped with a warning. */
export function buildLlmChain(inputs: LlmChainInputs): LlmChain {
  const { config, deps, apiKey, onWarning, sessionAffinity, home, sessionId, redact } = inputs;
  const trace = config.debug?.trace;
  const extra = {
    ...(sessionAffinity ? { sessionAffinity } : {}),
    ...(trace !== undefined ? { trace } : {}),
    ...(home !== undefined ? { home } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    env: deps.env,
    ...(redact ? { redact } : {}),
    onNotice: onWarning,
  };
  const buildClient =
    deps.createLlmClient ??
    ((llm: Config["llm"], key: string) => buildLlmClient(llm, key, undefined, extra));
  // With more than one provider the history can cross from one to another.
  const primaryId = providerId(config.llm);
  const several = (config.llm.fallbacks ?? []).some((fb) => providerId(fallbackLlmConfig(config.llm, fb)) !== primaryId);
  const bind: LlmChain["bind"] = (client, llm) =>
    several || inputs.marked === true ? bindToProvider(client, providerId(llm), primaryId) : client;
  const primary: LlmClient = bind(buildClient(config.llm, apiKey), config.llm);
  const fallbackEntries: FallbackEntry[] = [];
  const fallbackProviders: string[] = [];
  if (config.llm.fallbacks !== undefined && config.llm.fallbacks.length > 0) {
    for (const fb of config.llm.fallbacks) {
      const keyEnv = fb.apiKeyEnv ?? config.llm.apiKeyEnv;
      const key = keyEnv === "" ? "" : (deps.env[keyEnv] ?? "");
      if (keyEnv !== "" && key === "") {
        onWarning(`fallback ${fb.provider}/${fb.model} skipped: environment variable ${keyEnv} is not set`);
        continue;
      }
      const variant = fallbackLlmConfig(config.llm, fb);
      const client = bind(buildClient(variant, key), variant);
      const sameModel = variant.provider === config.llm.provider && variant.model === config.llm.model;
      fallbackEntries.push({ client: sameModel ? client : withOwnLimits(client, variant), model: fb.model });
      fallbackProviders.push(providerId(variant));
    }
  }
  const wrapFallbacks = (client: LlmClient, policy?: FallbackPolicy, skipProviderId?: string): LlmClient => {
    if (policy === "none" || fallbackEntries.length === 0) return client;
    const entries =
      skipProviderId === undefined
        ? fallbackEntries
        : fallbackEntries.filter((_, i) => fallbackProviders[i] !== skipProviderId);
    return entries.length === 0 ? client : createFallbackLlmClient([{ client }, ...entries]);
  };
  const llm: LlmClient = fallbackEntries.length > 0 ? createFallbackLlmClient([{ client: primary }, ...fallbackEntries]) : primary;
  return { llm, primary, fallbackEntries, wrapFallbacks, buildClient, bind };
}
