// models.dev catalog cache: `<home>/cache/models-dev.json` stores the compact parsed catalog
// (`{ version: 1, fetchedAt, models }`) so startup never double-parses multi-MB JSON blobs, while
// remaining backwards-compatible with legacy `{ fetchedAt, body }` caches. Loading never waits for
// the network and never throws: a fresh (< 24h) cache wins; a stale or missing one is answered at
// once (stale or empty) with one background refresh. A failed first fetch is remembered for a
// short while (`failedAt`) so an offline machine does not try on every start.

import { existsSync, readFileSync } from "node:fs";
import { modelRegistryCachePath } from "../../config";
import { parseModelsDevCatalog, type ModelRegistry, type RegistryModel, type RegistryProviders } from "../../llm";
import { atomicWriteFileSync } from "../../shared/atomic-file";

export const REGISTRY_FRESH_MS = 24 * 60 * 60 * 1000;
export const REGISTRY_RETRY_MS = 10 * 60 * 1000;

interface CompactCacheFile {
  version: 1;
  fetchedAt: number;
  models: Record<string, RegistryModel>;
  /** Provider -> its model ids; absent in caches written before the model picker. */
  providers?: RegistryProviders;
  /** Set when there has never been a successful fetch. */
  failedAt?: number;
}

interface LegacyCacheFile {
  fetchedAt: number;
  body: string;
}

interface Cache {
  fetchedAt: number;
  failedAt?: number;
  registry: ModelRegistry;
  providers?: RegistryProviders;
}

function readCache(home: string): Cache | undefined {
  try {
    const parsed = JSON.parse(readFileSync(modelRegistryCachePath(home), "utf8")) as
      | Partial<CompactCacheFile>
      | Partial<LegacyCacheFile>;
    if (typeof parsed.fetchedAt !== "number") return undefined;
    if (
      "models" in parsed &&
      typeof parsed.models === "object" &&
      parsed.models !== null &&
      !Array.isArray(parsed.models)
    ) {
      const map = new Map<string, RegistryModel>();
      for (const [id, m] of Object.entries(parsed.models)) {
        if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
        if (m && typeof m === "object") map.set(id, m);
      }
      return {
        fetchedAt: parsed.fetchedAt,
        ...(typeof parsed.failedAt === "number" ? { failedAt: parsed.failedAt } : {}),
        ...(typeof parsed.providers === "object" && parsed.providers !== null ? { providers: parsed.providers } : {}),
        registry: map,
      };
    }
    if ("body" in parsed && typeof parsed.body === "string") {
      const catalog = parseModelsDevCatalog(parsed.body);
      return { fetchedAt: parsed.fetchedAt, registry: catalog.models, providers: catalog.providers };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function writeCache(path: string, payload: CompactCacheFile): void {
  try {
    atomicWriteFileSync(path, JSON.stringify(payload), { dirMode: 0o700 });
  } catch {
    // the cache is optional
  }
}

const inFlightRefreshes = new Map<string, Promise<void>>();

/** Returns the active background refresh promise for `home`, if one is running. */
export function pendingRegistryRefresh(home: string): Promise<void> | undefined {
  return inFlightRefreshes.get(modelRegistryCachePath(home));
}

function startBackgroundRefresh(
  home: string,
  hasCatalog: boolean,
  fetcher: () => Promise<string>,
  now: () => number,
): void {
  const cachePath = modelRegistryCachePath(home);
  if (inFlightRefreshes.has(cachePath)) return;
  const task = (async () => {
    let parsed: ReturnType<typeof parseModelsDevCatalog> | undefined;
    try {
      parsed = parseModelsDevCatalog(await fetcher());
    } catch {
      // keep what is there
    }
    // A home folder removed in the meantime must not come back.
    if (!existsSync(home)) return;
    if (parsed !== undefined && parsed.models.size > 0) {
      const { models, providers } = parsed;
      writeCache(cachePath, { version: 1, fetchedAt: now(), models: Object.fromEntries(models), providers });
    } else if (!hasCatalog) {
      writeCache(cachePath, { version: 1, fetchedAt: 0, failedAt: now(), models: {} });
    }
  })().finally(() => {
    inFlightRefreshes.delete(cachePath);
  });
  inFlightRefreshes.set(cachePath, task);
}

/** The cached catalog's providers and their models; empty when there is none. */
export function readRegistryProviders(home: string): RegistryProviders {
  return readCache(home)?.providers ?? {};
}

export function registryCacheExists(home: string): boolean {
  return existsSync(modelRegistryCachePath(home));
}

/**
 * The registry to price/size models with, from the cache only. A stale or missing cache starts one
 * background refresh with `fetcher` (production only). Returns an empty registry when nothing is
 * cached yet — callers then use the built-in tables.
 */
export async function loadModelRegistry(
  home: string,
  fetcher: (() => Promise<string>) | undefined,
  now: () => number = Date.now,
): Promise<ModelRegistry> {
  const cached = readCache(home);
  const fresh =
    cached !== undefined &&
    (cached.failedAt !== undefined
      ? now() - cached.failedAt < REGISTRY_RETRY_MS
      : now() - cached.fetchedAt < REGISTRY_FRESH_MS);
  if (!fresh && fetcher !== undefined) startBackgroundRefresh(home, (cached?.registry.size ?? 0) > 0, fetcher, now);
  return cached?.registry ?? new Map();
}
