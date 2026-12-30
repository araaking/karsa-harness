// The models `/model` can offer, per configured provider: the current one, the configured ones and the
// provider's own list (cached in the Karsa home), with the models.dev catalog as the fallback; plus
// the models used recently, each with the provider it ran on.

import type { Config } from "../../config";
import { listModelIds, type RegistryProviders } from "../../llm";
import type { CliDeps, ListModelsQuery } from "../deps";
import { readRegistryProviders } from "../store/models-cache";
import { readProviderModels, writeProviderModels } from "../store/provider-models";
import { readSpend } from "../store/spend";
import { errorMessage } from "../../shared/errors";
import { llmEndpoint } from "./session-llm";
import { catalogProviderFor, missingKey, type ProviderSlot } from "./session-providers";

export const PROVIDER_MODELS_TTL_MS = 24 * 60 * 60 * 1000;
/** How long `/model` waits for a provider's list. */
const PICKER_FETCH_TIMEOUT_MS = 3000;
const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_MAX = 8;
const PROVIDER_MAX = 2000;

/** Safe category of a `/models` fetch failure (never holds headers, body, URL or keys). */
export type ModelFetchFailure =
  | { reason: "auth"; status: number }
  | { reason: "unsupported"; status: number }
  | { reason: "rate_limit" }
  | { reason: "http"; status: number }
  | { reason: "timeout" }
  | { reason: "invalid_response" }
  | { reason: "network" };

export function classifyModelFetchError(err: unknown): ModelFetchFailure {
  const msg = errorMessage(err);
  const statusMatch = /^HTTP\s+(\d{3})\b/.exec(msg);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    if (status === 401 || status === 403) return { reason: "auth", status };
    if (status === 404 || status === 405 || status === 501) return { reason: "unsupported", status };
    if (status === 429) return { reason: "rate_limit" };
    return { reason: "http", status };
  }
  if (/timed out|aborted|TimeoutError|AbortError/i.test(msg)) return { reason: "timeout" };
  if (/not JSON/i.test(msg)) return { reason: "invalid_response" };
  return { reason: "network" };
}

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
export const offerable = (id: string): boolean => id !== "" && id.length <= 200 && !/[\s\p{Cc}\p{Cf}]/u.test(id);

/** What models.dev says a provider offers. */
function catalogModels(endpoint: string, providers: RegistryProviders): string[] {
  const known = catalogProviderFor(endpoint);
  if (known !== undefined && providers[known]) return providers[known].models;
  if (!URL.canParse(endpoint)) return [];
  const bare = (url: string) => url.replace(/\/+$/, "").replace(/\/v1$/, "");
  return Object.values(providers).find((p) => p.api !== undefined && bare(p.api) === bare(endpoint))?.models ?? [];
}

/** Where a list came from: the provider itself, or what stands in for it. */
export type ModelSource = "provider" | "registry" | "configured";

export interface ProviderModelList {
  slot: ProviderSlot;
  /** The current model (on its provider), the configured ones, then the listed ones. */
  ids: string[];
  /** What the provider (or models.dev for it) listed. */
  listed: string[];
  source: ModelSource;
  /** The key variable that is not set, so the provider was not asked and cannot be used. */
  missing?: string;
  /** Safe failure category when fetching the provider's own list failed. */
  fetchError?: ModelFetchFailure;
}

export interface ModelRef {
  provider: string;
  model: string;
}

export interface Catalog {
  providers: ProviderModelList[];
  recent: ModelRef[];
}

export interface ModelCatalog {
  /** Every provider's models. May ask the providers. */
  list(): Promise<Catalog>;
  /** The same without asking anyone, for completion while typing. */
  peek(): Catalog;
}

/** The last models used, newest first, each on the provider that offers it. */
async function recentModels(home: string, now: number, lists: ProviderModelList[]): Promise<ModelRef[]> {
  let used: { model: string; provider?: string }[];
  try {
    used = (await readSpend(home, now - RECENT_MS)).filter((e) => e.kind === "prompt").sort((a, b) => b.t - a.t);
  } catch {
    return [];
  }
  const names = (list: ProviderModelList, model: string) => list.listed.includes(model) || list.slot.configured.includes(model);
  const out = new Map<string, ModelRef>();
  for (const { model, provider } of used) {
    const ran = lists.find((l) => l.slot.id === provider);
    // A model used with another provider would fail on this one.
    const target =
      ran && (ran.listed.length === 0 || names(ran, model))
        ? ran
        : (lists.find((l) => names(l, model)) ?? (provider === undefined && lists[0]!.listed.length === 0 ? lists[0] : undefined));
    if (!target) continue;
    out.set(`${target.slot.id} ${model}`, { provider: target.slot.id, model });
    if (out.size === RECENT_MAX) break;
  }
  return [...out.values()];
}

export function createModelCatalog(i: {
  config: Config;
  slots: readonly ProviderSlot[];
  home: string;
  deps: Pick<CliDeps, "env" | "now" | "listModels">;
  current: () => ModelRef;
}): ModelCatalog {
  const { slots, home, deps } = i;
  let last: Catalog | undefined;

  const cached = (slot: ProviderSlot) => readProviderModels(home, slot.id);

  const listOf = (slot: ProviderSlot, listed: string[], source: ModelSource, fetchError?: ModelFetchFailure): ProviderModelList => {
    const current = i.current();
    const missing = missingKey(slot, deps.env);
    const own = current.provider === slot.id ? [current.model] : [];
    return {
      slot,
      ids: [...new Set([...own, ...[...slot.configured, ...listed].filter(offerable)])],
      listed,
      source,
      ...(missing !== undefined ? { missing } : {}),
      ...(fetchError !== undefined ? { fetchError } : {}),
    };
  };

  const fetchList = async (slot: ProviderSlot): Promise<ProviderModelList> => {
    if (missingKey(slot, deps.env) !== undefined) return listOf(slot, [], "configured");
    const known = cached(slot);
    if (known && deps.now() - known.fetchedAt < PROVIDER_MODELS_TTL_MS) return listOf(slot, known.models, "provider");
    const { provider, baseUrl, apiKeyEnv } = slot.llm;
    let fetchError: ModelFetchFailure | undefined;
    try {
      // A provider's key only ever goes to that provider's own endpoint.
      const apiKey = apiKeyEnv === "" ? "" : (deps.env[apiKeyEnv] ?? "");
      const query = { provider, ...(baseUrl !== undefined ? { baseUrl } : {}), apiKey };
      const ids = (await fetchProviderModels(deps, query, PICKER_FETCH_TIMEOUT_MS)).filter(offerable).slice(0, PROVIDER_MAX);
      if (ids.length > 0) {
        writeProviderModels(home, slot.id, { fetchedAt: deps.now(), models: ids });
        return listOf(slot, ids, "provider");
      }
    } catch (err) {
      // Only a safe category is kept; raw error text may quote the request.
      fetchError = classifyModelFetchError(err);
    }
    const ids = catalogModels(llmEndpoint(slot.llm), readRegistryProviders(home)).filter(offerable);
    return listOf(slot, ids, ids.length > 0 ? "registry" : "configured", fetchError);
  };

  /** The primary's extra configured ids (`[pricing]`) that only another provider offers are that one's. */
  const settle = (lists: ProviderModelList[]): ProviderModelList[] => {
    const [primary, ...others] = lists as [ProviderModelList, ...ProviderModelList[]];
    const current = i.current();
    const elsewhere = new Set(others.flatMap((l) => l.listed));
    const own = new Set([...primary.listed, i.config.llm.model, ...(current.provider === primary.slot.id ? [current.model] : [])]);
    return [{ ...primary, ids: primary.ids.filter((id) => own.has(id) || !elsewhere.has(id)) }, ...others];
  };

  return {
    async list() {
      const providers = settle(await Promise.all(slots.map(fetchList)));
      last = { providers, recent: await recentModels(home, deps.now(), providers) };
      return last;
    },
    peek() {
      if (!last) return { providers: settle(slots.map((s) => listOf(s, cached(s)?.models ?? [], "provider"))), recent: [] };
      // The current model may have changed since.
      return { ...last, providers: settle(last.providers.map((l) => listOf(l.slot, l.listed, l.source))) };
    },
  };
}
