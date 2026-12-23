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
import { createSecretRedactor, imageByteLimit } from "../../core";
import { createTracingFetch } from "../store/trace";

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

export interface BuildLlmClientExtra {
  sessionAffinity?: string;
  /** Opt-in HTTP trace logging (F1-14): wraps fetch when `trace` is true or `env.KARSA_TRACE === "1"`. */
  trace?: boolean;
  /** Karsa home directory where `<home>/traces/<sessionId>.jsonl` is written when tracing is enabled. */
  home?: string;
  sessionId?: string;
  /** Environment map checked for `KARSA_TRACE=1`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional extra redactor chained before built-in secret/value redaction. */
  redact?: (text: string) => string;
  /** One-off notices from the adapter (a parameter the server refused). */
  onNotice?: (message: string) => void;
}

/** Opt-in HTTP trace switch: enabled only by `[debug] trace = true` or `KARSA_TRACE=1`. */
export function isTraceEnabled(trace?: boolean, env?: Readonly<Record<string, string | undefined>>): boolean {
  return trace === true || env?.KARSA_TRACE === "1";
}

/** `fetch` is a test seam. */
export function buildLlmClient(
  llm: LlmConfig,
  apiKey: string,
  fetch?: FetchFn,
  extra?: BuildLlmClientExtra,
): LlmClient {
  const headers = sessionAffinityHeaders(llm.baseUrl, extra?.sessionAffinity);
  let effectiveFetch = fetch;
  if (isTraceEnabled(extra?.trace, extra?.env) && extra?.home && extra?.sessionId) {
    const redactor = createSecretRedactor({ patterns: true });
    if (apiKey) redactor.register(llm.apiKeyEnv || "API_KEY", apiKey);
    const baseRedact = extra.redact;
    effectiveFetch = createTracingFetch({
      home: extra.home,
      sessionId: extra.sessionId,
      ...(fetch ? { baseFetch: fetch } : {}),
      redact: (text) => redactor.redact(baseRedact ? baseRedact(text) : text),
    });
  }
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
      ...(effectiveFetch ? { fetch: effectiveFetch } : {}),
    };
    return createAnthropicClient(options);
  }
  const options: OpenAiCompatOptions = {
    baseUrl: llm.baseUrl ?? "",
    apiKey,
    ...(llm.maxTokensParam !== undefined ? { maxTokensParam: llm.maxTokensParam } : {}),
    ...(extra?.onNotice ? { onNotice: extra.onNotice } : {}),
    ...(headers ? { headers } : {}),
    ...timeouts(llm),
    ...(effectiveFetch ? { fetch: effectiveFetch } : {}),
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
