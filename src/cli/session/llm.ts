// Builds the real LLM adapter from the config.

import type { LlmConfig } from "../../config";
import {
  createAnthropicClient,
  createOpenAiCompatClient,
  type AnthropicOptions,
  type FetchFn,
  type LlmClient,
  type OpenAiCompatOptions,
  type PriceOverrides,
} from "../../llm";
import type { Config } from "../../config";
import { imageByteLimit } from "../../core";

/**
 * Largest image (decoded bytes) the configured provider chain accepts: the strictest of the primary
 * and the fallbacks, since a fallback may serve the same request (Anthropic: 5 MB, others: 20 MB).
 */
export function imageByteLimitForConfig(config: Pick<Config, "llm">): number {
  const anthropicInChain =
    config.llm.provider === "anthropic" || (config.llm.fallbacks ?? []).some((f) => f.provider === "anthropic");
  return imageByteLimit(anthropicInChain ? "anthropic" : config.llm.provider);
}

/** Config seconds as the adapters' millisecond options; unset keeps the adapter default. */
function timeouts(llm: LlmConfig): { connectTimeoutMs?: number; idleTimeoutMs?: number } {
  return {
    ...(llm.connectTimeoutS !== undefined ? { connectTimeoutMs: Math.round(llm.connectTimeoutS * 1000) } : {}),
    ...(llm.idleTimeoutS !== undefined ? { idleTimeoutMs: Math.round(llm.idleTimeoutS * 1000) } : {}),
  };
}

/** True when `baseUrl` points at Vercel AI Gateway (which supports `x-session-affinity` for cache locality). */
export function isVercelAiGateway(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "ai-gateway.vercel.sh";
  } catch {
    return false;
  }
}

/** Extra headers for a session's LLM requests (currently `x-session-affinity` on Vercel AI Gateway). */
export function sessionAffinityHeaders(
  baseUrl: string | undefined,
  sessionAffinity: string | undefined,
): Record<string, string> | undefined {
  if (!sessionAffinity || !isVercelAiGateway(baseUrl)) return undefined;
  return { "x-session-affinity": sessionAffinity };
}

/** `fetch` is a test seam. */
export function buildLlmClient(
  llm: LlmConfig,
  apiKey: string,
  fetch?: FetchFn,
  extra?: { sessionAffinity?: string },
): LlmClient {
  const headers = sessionAffinityHeaders(llm.baseUrl, extra?.sessionAffinity);
  if (llm.provider === "anthropic") {
    const options: AnthropicOptions = {
      apiKey,
      ...(llm.baseUrl !== undefined ? { baseUrl: llm.baseUrl } : {}),
      ...(llm.anthropicVersion !== undefined ? { version: llm.anthropicVersion } : {}),
      ...(llm.autoCache !== undefined ? { autoCache: llm.autoCache } : {}),
      ...(llm.eagerInputStreaming !== undefined ? { eagerInputStreaming: llm.eagerInputStreaming } : {}),
      ...(llm.effort !== undefined ? { effort: llm.effort } : {}),
      ...(headers ? { headers } : {}),
      ...timeouts(llm),
      ...(fetch ? { fetch } : {}),
    };
    return createAnthropicClient(options);
  }
  const options: OpenAiCompatOptions = {
    baseUrl: llm.baseUrl ?? "",
    apiKey,
    ...(llm.maxTokensParam !== undefined ? { maxTokensParam: llm.maxTokensParam } : {}),
    ...(headers ? { headers } : {}),
    ...timeouts(llm),
    ...(fetch ? { fetch } : {}),
  };
  return createOpenAiCompatClient(options);
}

/** Field-wise merge: `over` (config) wins per field over `base` (models.dev registry). */
export function mergePriceOverrides(base: PriceOverrides, over: PriceOverrides): PriceOverrides {
  const out: Record<string, Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>> = {};
  for (const [model, p] of Object.entries(base)) out[model] = { ...p };
  for (const [model, p] of Object.entries(over)) out[model] = { ...out[model], ...p };
  return out;
}

/** `[pricing."<model>"]` tables as the overrides the pricing functions take. */
export function priceOverrides(pricing: Config["pricing"]): PriceOverrides {
  const out: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> = {};
  for (const [model, p] of Object.entries(pricing)) {
    out[model] = {
      input: p.input,
      output: p.output,
      ...(p.cacheRead !== undefined ? { cacheRead: p.cacheRead } : {}),
      ...(p.cacheWrite !== undefined ? { cacheWrite: p.cacheWrite } : {}),
    };
  }
  return out;
}
