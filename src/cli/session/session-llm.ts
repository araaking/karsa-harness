// LLM wiring of a session: the primary client with its fallback chain, and per-role variants
// (subagent, review, compaction) that may run on their own model/provider.

import { createFallbackLlmClient, type FallbackEntry, type LlmClient } from "../../llm";
import type { Config, FallbackPolicy } from "../../config";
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
  },
): Config["llm"] {
  const provider = over.provider ?? primary.provider;
  const sameProvider = provider === primary.provider;
  const model = over.model ?? primary.model;
  const sameModel = sameProvider && model === primary.model;
  const baseUrl = over.baseUrl !== undefined ? over.baseUrl : sameProvider ? primary.baseUrl : undefined;
  const contextWindow =
    over.contextWindow !== undefined ? over.contextWindow : sameModel ? primary.contextWindow : undefined;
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
  return out;
}

export interface LlmChainInputs {
  config: Config;
  deps: Pick<CliDeps, "env" | "createLlmClient">;
  apiKey: string;
  /** Opaque per-session id sent as `x-session-affinity` to Vercel AI Gateway for cache locality. */
  sessionAffinity?: string;
  onWarning: (message: string) => void;
}

export interface LlmChain {
  /** What the main agent calls: the primary client, or the fallback chain around it. */
  llm: LlmClient;
  primary: LlmClient;
  /** Validated fallback entries after the primary (missing env vars already warned once). */
  fallbackEntries: readonly FallbackEntry[];
  /** Wraps a role's own client with the main fallback chain unless `policy === "none"`. */
  wrapFallbacks: (client: LlmClient, policy?: FallbackPolicy) => LlmClient;
  /** Builds one more client (for a role with its own model/provider) through the same seam. */
  buildClient: (llm: Config["llm"], apiKey: string) => LlmClient;
}

/** The primary client plus configured fallbacks; a fallback whose key variable is unset is skipped with a warning. */
export function buildLlmChain(inputs: LlmChainInputs): LlmChain {
  const { config, deps, apiKey, onWarning, sessionAffinity } = inputs;
  const buildClient =
    deps.createLlmClient ??
    ((llm: Config["llm"], key: string) =>
      buildLlmClient(llm, key, undefined, sessionAffinity ? { sessionAffinity } : undefined));
  const primary: LlmClient = buildClient(config.llm, apiKey);
  const fallbackEntries: FallbackEntry[] = [];
  if (config.llm.fallbacks !== undefined && config.llm.fallbacks.length > 0) {
    for (const fb of config.llm.fallbacks) {
      const keyEnv = fb.apiKeyEnv ?? config.llm.apiKeyEnv;
      const key = keyEnv === "" ? "" : (deps.env[keyEnv] ?? "");
      if (keyEnv !== "" && key === "") {
        onWarning(`fallback ${fb.provider}/${fb.model} skipped: environment variable ${keyEnv} is not set`);
        continue;
      }
      fallbackEntries.push({
        client: buildClient(
          buildVariantLlmConfig(config.llm, {
            provider: fb.provider,
            model: fb.model,
            apiKeyEnv: keyEnv,
            ...(fb.baseUrl !== undefined ? { baseUrl: fb.baseUrl } : {}),
          }),
          key,
        ),
        model: fb.model,
      });
    }
  }
  const wrapFallbacks = (client: LlmClient, policy?: FallbackPolicy): LlmClient =>
    policy === "none" || fallbackEntries.length === 0 ? client : createFallbackLlmClient([{ client }, ...fallbackEntries]);
  const llm: LlmClient = fallbackEntries.length > 0 ? createFallbackLlmClient([{ client: primary }, ...fallbackEntries]) : primary;
  return { llm, primary, fallbackEntries, wrapFallbacks, buildClient };
}
