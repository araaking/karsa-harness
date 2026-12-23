// The models `/model` can offer: the current one, the configured ones, recently used ones, and the
// provider's own list (cached in the Karsa home), with the models.dev catalog as the fallback.

import type { Config } from "../../config";
import { listModelIds, type RegistryProviders } from "../../llm";
import type { CliDeps, ListModelsQuery } from "../deps";
import { readRegistryProviders } from "../store/models-cache";
import { readProviderModels, writeProviderModels } from "../store/provider-models";
import { readSpend } from "../store/spend";
import { configuredModels } from "./model-switch";

export const PROVIDER_MODELS_TTL_MS = 24 * 60 * 60 * 1000;
/** How long `/model` waits for the provider's list. */
const PICKER_FETCH_TIMEOUT_MS = 3000;
const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_MAX = 8;
const PROVIDER_MAX = 2000;

/** The models.dev provider of endpoints whose catalog entry names no URL (or another path). */
const CATALOG_HOSTS: Readonly<Record<string, string>> = {
  "api.anthropic.com": "anthropic",
  "api.openai.com": "openai",
  "ai-gateway.vercel.sh": "vercel",
  "openrouter.ai": "openrouter",
  "api.deepseek.com": "deepseek",
  "api.groq.com": "groq",
  "api.mistral.ai": "mistral",
  "api.x.ai": "xai",
  "api.together.xyz": "togetherai",
  "generativelanguage.googleapis.com": "google",
};

/**
 * The provider's own model list, as `karsa setup` and `/model` ask for it. With `timeoutMs` the
 * caller is never kept longer than that.
 */
export async function fetchProviderModels(
  deps: Pick<CliDeps, "listModels">,
  query: ListModelsQuery,
  timeoutMs?: number,
): Promise<string[]> {
  const asked = deps.listModels
    ? deps.listModels(query)
    : listModelIds(query.provider, query.baseUrl, query.apiKey, undefined, timeoutMs);
  if (timeoutMs === undefined) return asked;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Could not list models: timed out")), timeoutMs);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** An id that can be typed and shown: a provider's answer is not trusted to be that. */
const offerable = (id: string): boolean => id !== "" && id.length <= 200 && !/[\s\p{Cc}\p{Cf}]/u.test(id);

const endpointOf = (config: Config): string =>
  (config.llm.baseUrl ?? (config.llm.provider === "anthropic" ? "https://api.anthropic.com" : "")).replace(/\/+$/, "");

/** What models.dev says the configured provider offers. */
function catalogModels(endpoint: string, providers: RegistryProviders): string[] {
  if (!URL.canParse(endpoint)) return [];
  const known = CATALOG_HOSTS[new URL(endpoint).hostname];
  if (known !== undefined && providers[known]) return providers[known].models;
  const bare = (url: string) => url.replace(/\/+$/, "").replace(/\/v1$/, "");
  return Object.values(providers).find((p) => p.api !== undefined && bare(p.api) === bare(endpoint))?.models ?? [];
}

async function recentModels(home: string, now: number): Promise<string[]> {
  try {
    const entries = (await readSpend(home, now - RECENT_MS)).filter((e) => e.kind === "prompt");
    return [...new Set(entries.sort((a, b) => b.t - a.t).map((e) => e.model))].slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/** Where the list came from: the provider itself, or what stands in for it. */
export type ModelSource = "provider" | "registry" | "configured";

export interface ModelCatalog {
  /** Every model on offer, the current one first. May ask the provider. */
  list(): Promise<{ ids: string[]; source: ModelSource }>;
  /** The same without asking anyone, for completion while typing. */
  peek(): string[];
}

export function createModelCatalog(i: {
  config: Config;
  home: string;
  deps: Pick<CliDeps, "env" | "now" | "listModels">;
  current: () => string;
}): ModelCatalog {
  const { config, home, deps } = i;
  const { provider, baseUrl, apiKeyEnv } = config.llm;
  const endpoint = endpointOf(config);
  const cacheKey = `${provider} ${endpoint}`;
  let last: string[] | undefined;

  const merge = (...ids: string[][]): string[] => [...new Set([i.current(), ...ids.flat().filter(offerable)])];

  const fromProvider = async (): Promise<{ ids: string[]; source: ModelSource }> => {
    const cached = readProviderModels(home, cacheKey);
    if (cached && deps.now() - cached.fetchedAt < PROVIDER_MODELS_TTL_MS) return { ids: cached.models, source: "provider" };
    // The key only ever goes to the configured endpoint.
    const apiKey = apiKeyEnv === "" ? "" : (deps.env[apiKeyEnv] ?? "");
    try {
      if (apiKeyEnv === "" || apiKey !== "") {
        const query = { provider, ...(baseUrl !== undefined ? { baseUrl } : {}), apiKey };
        const ids = (await fetchProviderModels(deps, query, PICKER_FETCH_TIMEOUT_MS)).filter(offerable).slice(0, PROVIDER_MAX);
        if (ids.length > 0) {
          writeProviderModels(home, cacheKey, { fetchedAt: deps.now(), models: ids });
          return { ids, source: "provider" };
        }
      }
    } catch {
      // The error may quote the request: it is neither shown nor logged.
    }
    const ids = catalogModels(endpoint, readRegistryProviders(home)).filter(offerable);
    return { ids, source: ids.length > 0 ? "registry" : "configured" };
  };

  return {
    async list() {
      const [listed, recent] = await Promise.all([fromProvider(), recentModels(home, deps.now())]);
      // A model used with another provider would fail here.
      const offered = new Set(listed.ids);
      const used = offered.size === 0 ? recent : recent.filter((id) => offered.has(id));
      last = merge(configuredModels(config), used, listed.ids);
      return { ids: last, source: listed.source };
    },
    peek: () => (last ? merge(last) : merge(configuredModels(config), readProviderModels(home, cacheKey)?.models ?? [])),
  };
}
