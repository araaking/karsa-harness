// Per-session model knowledge: effective context windows and price overrides.

import type { Config } from "../../config";
import { contextWindowOf, registryContextWindow, registryPriceOverrides, type PriceOverrides } from "../../llm";
import type { CliDeps } from "../deps";
import { mergePriceOverrides, priceOverrides } from "./llm";
import { loadModelRegistry, pendingRegistryRefresh } from "../store/models-cache";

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
  const { config, home, deps } = opts;
  const read = async (fetcher: CliDeps["fetchModelsDev"]) => {
    const registry = await loadModelRegistry(home, fetcher, deps.now);
    const windowOf = (m: string): number | undefined => {
      const configured = m === config.llm.model ? config.llm.contextWindow : undefined;
      return (
        (configured !== undefined && Number.isFinite(configured) && configured > 0 ? configured : undefined) ??
        registryContextWindow(registry, m) ??
        contextWindowOf(m)
      );
    };
    const overrides = mergePriceOverrides(registryPriceOverrides(registry), priceOverrides(config.pricing));
    return { windowOf, overrides, contextWindow: windowOf(opts.model) };
  };
  let info = await read(deps.fetchModelsDev);
  // A model only the catalog knows, on a first run: without waiting there is no guard all session.
  // The refresh may also have finished already, so the cache is read again either way.
  if (info.contextWindow === undefined && deps.fetchModelsDev !== undefined) {
    await pendingRegistryRefresh(home);
    info = await read(undefined);
  }
  const { windowOf, overrides, contextWindow } = info;
  if (contextWindow === undefined) {
    opts.onWarning(
      `The context window of model "${opts.model}" is unknown, so the context-limit guard is off. Set llm.context_window in the config.`,
    );
  }
  return { windowOf, overrides, contextWindow };
}
