// Per-session model knowledge: effective context windows and price overrides.

import type { Config } from "../config";
import { contextWindowOf, registryContextWindow, registryPriceOverrides, type PriceOverrides } from "../llm";
import type { CliDeps } from "./deps";
import { mergePriceOverrides, priceOverrides } from "./llm";
import { loadModelRegistry } from "./registry";

export interface ModelInfo {
  /** Effective context window: explicit config for the primary model -> models.dev -> built-in table. */
  windowOf: (model: string) => number | undefined;
  overrides: PriceOverrides;
  /** Window of the session's main model. */
  contextWindow: number | undefined;
}

/**
 * The models.dev registry sits between the built-in tables and explicit config: config
 * `[pricing]`/`context_window` still win field-by-field. Cache-only unless a fetcher is wired.
 */
export async function resolveModelInfo(opts: {
  config: Config;
  home: string;
  deps: Pick<CliDeps, "fetchModelsDev" | "now">;
  model: string;
  onWarning: (message: string) => void;
}): Promise<ModelInfo> {
  const { config } = opts;
  const registry = await loadModelRegistry(opts.home, opts.deps.fetchModelsDev, opts.deps.now);
  const windowOf = (m: string): number | undefined => {
    const configured = m === config.llm.model ? config.llm.contextWindow : undefined;
    return (
      (configured !== undefined && Number.isFinite(configured) && configured > 0 ? configured : undefined) ??
      registryContextWindow(registry, m) ??
      contextWindowOf(m)
    );
  };
  const overrides = mergePriceOverrides(registryPriceOverrides(registry), priceOverrides(config.pricing));
  const contextWindow = windowOf(opts.model);
  if (contextWindow === undefined) {
    opts.onWarning(
      `The context window of model "${opts.model}" is unknown, so the context-limit guard is off. Set llm.context_window in the config.`,
    );
  }
  return { windowOf, overrides, contextWindow };
}
