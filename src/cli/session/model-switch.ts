// Switching the model of a live session (`/model`, ACP set_model) and the limits that go with each
// model (F1-13, IMP-07): a model only ever gets its own max_tokens and effort.

import type { Config } from "../../config";
import { costOf, type PriceOverrides } from "../../llm";

export interface ModelLimits {
  maxTokens: number | undefined;
  /** `undefined`: the client's configured default. `off`: none is sent. */
  effort: Config["llm"]["effort"] | "off";
}

/** Model ids `config.toml` names: the main model, its fallbacks, the role models and `[pricing]`. */
export function configuredModels(config: Config): string[] {
  const ids = [
    config.llm.model,
    ...(config.llm.fallbacks ?? []).map((f) => f.model),
    config.subagent?.model,
    config.review.model,
    config.compaction?.model,
    config.models?.fast,
    config.models?.strong,
    ...Object.values(config.modes ?? {}).map((m) => m.model),
    ...Object.keys(config.pricing),
  ];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
}

/** A model the config names, or one the model catalog (context window or price) knows. */
export function isKnownModel(
  config: Config,
  model: string,
  windowOf: (model: string) => number | undefined,
  overrides: PriceOverrides,
): boolean {
  return (
    configuredModels(config).includes(model) ||
    windowOf(model) !== undefined ||
    costOf(model, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, overrides) !== undefined
  );
}

/** What a request for `model` may carry: what the config says about THAT model, nothing of another's. */
export function modelLimits(config: Config, model: string): ModelLimits {
  if (model === config.llm.model) return { maxTokens: config.llm.maxTokens, effort: config.llm.effort };
  const fallback = config.llm.fallbacks?.find((f) => f.model === model);
  // "off" rather than nothing: the client built for the main model would add the main model's effort.
  return { maxTokens: fallback?.maxTokens, effort: fallback?.effort ?? "off" };
}
