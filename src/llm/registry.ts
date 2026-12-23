// models.dev registry parsing: a loose, never-throwing decoder for the public
// https://models.dev/api.json catalog. Only what Karsa prices/needs is read:
// context limit and per-million-token prices. Two catalog generations are supported
// (legacy flat `cost.input`, newer nested `cost.text.input.price`); anything else
// unrecognized is skipped per-model instead of failing the whole catalog.

import { isRecord } from "../shared/is-record";
import type { ModelPrice, PriceOverrides } from "./pricing";

export interface RegistryModel {
  contextWindow?: number;
  price?: Partial<Omit<ModelPrice, "above">>;
}

export type ModelRegistry = ReadonlyMap<string, RegistryModel>;

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** A price that is either a bare number or `{ price: number }` (newer catalog shape). */
function priceOf(v: unknown): number | undefined {
  const direct = num(v);
  if (direct !== undefined) return direct;
  if (isRecord(v)) return num(v.price);
  return undefined;
}

function cachePriceOf(v: unknown): number | undefined {
  const direct = priceOf(v);
  if (direct !== undefined) return direct;
  // Newer shape: cache is `{ read, write }` or a {write: {...}} split; caller picks the field.
  return undefined;
}

function fieldPrice(cache: unknown, field: "read" | "write"): number | undefined {
  if (!isRecord(cache)) return undefined;
  const direct = priceOf(cache[field]);
  if (direct !== undefined) return direct;
  const nested = cache[field];
  if (isRecord(nested)) return priceOf(nested[field]);
  return undefined;
}

function parseModel(raw: unknown): RegistryModel | undefined {
  if (!isRecord(raw)) return undefined;
  const out: RegistryModel = {};
  if (isRecord(raw.limit)) {
    const ctx = num(raw.limit.context);
    if (ctx !== undefined && ctx > 0) out.contextWindow = ctx;
  }
  if (isRecord(raw.cost)) {
    const price: Partial<Omit<ModelPrice, "above">> = {};
    const text = isRecord(raw.cost.text) ? raw.cost.text : undefined;
    const input = isRecord(text?.input) ? text.input : undefined;
    const output = isRecord(text?.output) ? text.output : undefined;
    const inP = priceOf(raw.cost.input) ?? (input ? priceOf(input) : undefined);
    const outP = priceOf(raw.cost.output) ?? (output ? priceOf(output) : undefined);
    if (inP !== undefined) price.input = inP;
    if (outP !== undefined) price.output = outP;
    const cacheRead =
      num(raw.cost.cache_read) ?? (input?.cache ? fieldPrice(input.cache, "read") : undefined);
    const cacheWriteLegacy = num(raw.cost.cache_write);
    const cacheWrite =
      cacheWriteLegacy ??
      (input?.cache ? fieldPrice(input.cache, "write") : undefined) ??
      (cachePriceOf(raw.cost.cache) ?? undefined);
    if (cacheRead !== undefined) price.cacheRead = cacheRead;
    if (cacheWrite !== undefined) price.cacheWrite = cacheWrite;
    if (price.input !== undefined || price.output !== undefined) out.price = price;
  }
  return out.contextWindow !== undefined || out.price !== undefined ? out : undefined;
}

/** Which models each catalog provider offers, and the endpoint it names (many providers name none). */
export type RegistryProviders = Readonly<Record<string, { api?: string; models: string[] }>>;

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Parses a models.dev catalog body into modelId -> {contextWindow, price}, and provider -> model ids
 * (without the models that cannot call tools). Accepts `{provider: {models: {id: model}}}` (the
 * api.json shape) and a bare `{models: {...}}`. First provider wins for a given id (providers repeat
 * models).
 */
export function parseModelsDevCatalog(text: string): { models: Map<string, RegistryModel>; providers: RegistryProviders } {
  const out = new Map<string, RegistryModel>();
  const providers: Record<string, { api?: string; models: string[] }> = {};
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { models: out, providers };
  }
  if (!isRecord(root)) return { models: out, providers };
  const addModels = (models: unknown): void => {
    if (!isRecord(models)) return;
    for (const [id, raw] of Object.entries(models)) {
      if (UNSAFE_KEYS.has(id) || out.has(id)) continue;
      const parsed = parseModel(raw);
      if (parsed) out.set(id, parsed);
    }
  };
  if (isRecord(root.models)) addModels(root.models);
  for (const [name, provider] of Object.entries(root)) {
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    addModels(provider.models);
    if (UNSAFE_KEYS.has(name)) continue;
    const ids = Object.entries(provider.models)
      .filter(([, raw]) => !isRecord(raw) || raw.tool_call !== false)
      .map(([id]) => id);
    if (ids.length > 0) providers[name] = { ...(typeof provider.api === "string" ? { api: provider.api } : {}), models: ids };
  }
  return { models: out, providers };
}

/** The models.dev catalog as modelId -> {contextWindow, price}. */
export function parseModelsDevRegistry(text: string): Map<string, RegistryModel> {
  return parseModelsDevCatalog(text).models;
}

export function registryContextWindow(registry: ModelRegistry, model: string): number | undefined {
  return registry.get(model)?.contextWindow;
}

/** Registry prices as pricing overrides (config `[pricing]` still wins field-by-field above this). */
export function registryPriceOverrides(registry: ModelRegistry): PriceOverrides {
  const out: Record<string, Partial<ModelPrice>> = {};
  for (const [id, m] of registry) {
    if (m.price) out[id] = { ...m.price };
  }
  return out;
}
