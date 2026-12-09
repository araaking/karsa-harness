// Price table and cost calculation. USD per million tokens.
//
// Sources (read 2026-12-09, standard tier, non-batch, no data-residency multiplier):
//   Anthropic prices:  https://platform.claude.com/docs/en/about-claude/pricing
//                      (cacheWrite = the 5-minute cache-write price: the adapter uses the default
//                      5-minute ephemeral cache)
//   Anthropic context: https://platform.claude.com/docs/en/about-claude/models/overview
//                      (as mirrored in the claude-api skill's shared/models.md, cached 2026-11-03)
//   OpenAI prices:     https://developers.openai.com/api/docs/pricing
//                      (OpenAI does not bill cache writes separately: cacheWrite = input price)
// Tiered: claude-haiku-5-5 costs more per token for a request whose prompt (all input tokens, cache reads
// and writes included) is over 100,000 tokens; that tier is `above`. Prices are per request, not blended.
// Left out on purpose (a number could not be verified or does not fit one flat price):
//   - OpenAI models with a long-context price tier (gpt-5.4 and newer flagships) and all models whose
//     cached-input price is not listed.
//   - OpenAI context windows: the pricing page does not list them.
// A model that is not in the table reports `undefined` ("unknown"), never 0. Config overrides are
// passed in by the caller.

import type { Usage } from "./types";

/** Prices that replace the base ones for a request whose total input tokens exceed `inputTokens`. */
export interface PriceTier {
  inputTokens: number;
  input: number;
  output: number;
  /** Left out when not known: cost is then unknown whenever cache tokens are used in this tier. */
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Optional single tier for long prompts. */
  above?: PriceTier;
}

const M = 1_000_000;

const OPUS_5: ModelPrice = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const HAIKU_4_5: ModelPrice = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };

export const PRICES: Readonly<Record<string, ModelPrice>> = {
  // Anthropic
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5": OPUS_5,
  "claude-opus-4-8": OPUS_5,
  "claude-opus-4-7": OPUS_5,
  "claude-opus-4-6": OPUS_5,
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    above: { inputTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
  "claude-haiku-4-5": HAIKU_4_5,
  "claude-haiku-4-5-20251001": HAIKU_4_5,
  // OpenAI
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
};

/** Context window in tokens (Anthropic only; see the header). */
export const CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  "claude-fable-5-2": 1_000_000,
  "claude-fable-5-1": 1_000_000,
  "claude-fable-5": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-4-8": 1_000_000,
  "claude-opus-4-7": 1_000_000,
  "claude-opus-4-6": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "claude-haiku-4-5": 200_000,
  "claude-haiku-4-5-20251001": 200_000,
};

/** Per-model price overrides (from config). Fields left out fall back to the table entry. */
export type PriceOverrides = Readonly<Record<string, Partial<ModelPrice>>>;

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Cost of one call in USD, or `undefined` when the price of the model is unknown. A component is only
 * needed when it was actually used (a model with no known cache price is still priced if the call
 * used no cache tokens), but a missing price for used tokens makes the whole cost unknown.
 */
export function costOf(model: string, usage: Usage, overrides?: PriceOverrides): number | undefined {
  const base = own(PRICES, model) ? PRICES[model] : undefined;
  const over = overrides && own(overrides, model) ? overrides[model] : undefined;
  const merged: Partial<ModelPrice> = { ...base, ...over };
  const tier = merged.above;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const price: Partial<Omit<ModelPrice, "above">> =
    tier && promptTokens > tier.inputTokens
      ? { input: tier.input, output: tier.output, cacheRead: tier.cacheRead, cacheWrite: tier.cacheWrite }
      : merged;
  let total = 0;
  const parts: Array<["input" | "output" | "cacheRead" | "cacheWrite", number]> = [
    ["input", usage.input],
    ["output", usage.output],
    ["cacheRead", usage.cacheRead],
    ["cacheWrite", usage.cacheWrite],
  ];
  if (base === undefined && over === undefined) return undefined;
  for (const [key, tokens] of parts) {
    if (tokens <= 0) continue;
    const p = price[key];
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0) return undefined;
    total += (tokens * p) / M;
  }
  // A model with no price at all must not look free.
  if (!parts.some(([key]) => typeof price[key] === "number")) return undefined;
  return total;
}

/** Context window of the model in tokens; the override wins; `undefined` when unknown. */
export function contextWindowOf(model: string, override?: number): number | undefined {
  if (override !== undefined && Number.isFinite(override) && override > 0) return override;
  return own(CONTEXT_WINDOWS, model) ? CONTEXT_WINDOWS[model] : undefined;
}
