// models.dev catalog cache: `<home>/cache/models-dev.json` stores the compact parsed catalog
// (`{ version: 1, fetchedAt, models }`) so startup never double-parses multi-MB JSON blobs, while
// remaining backwards-compatible with legacy `{ fetchedAt, body }` caches. Fresh (< 24h) cache
// wins; stale cache returns immediately and triggers one non-blocking background refresh
// (stale-while-revalidate). Only a cold start with no cache waits for a fetch. Loading never throws.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { modelRegistryCachePath } from "../config";
import { parseModelsDevRegistry, type ModelRegistry, type RegistryModel } from "../llm";

export const REGISTRY_FRESH_MS = 24 * 60 * 60 * 1000;

interface CompactCacheFile {
  version: 1;
  fetchedAt: number;
  models: Record<string, RegistryModel>;
}

interface LegacyCacheFile {
  fetchedAt: number;
  body: string;
}

function readCache(home: string): { fetchedAt: number; registry: ModelRegistry } | undefined {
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
      return { fetchedAt: parsed.fetchedAt, registry: map };
    }
    if ("body" in parsed && typeof parsed.body === "string") {
      return { fetchedAt: parsed.fetchedAt, registry: parseModelsDevRegistry(parsed.body) };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function writeCacheAtomic(path: string, fetchedAt: number, registry: ModelRegistry): void {
  const dir = dirname(path);
  const payload: CompactCacheFile = {
    version: 1,
    fetchedAt,
    models: Object.fromEntries(registry.entries()),
  };
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(payload), "utf8");
    renameSync(tmp, path);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

const inFlightRefreshes = new Map<string, Promise<void>>();

/** Returns the active background refresh promise for `home`, if one is running. */
export function pendingRegistryRefresh(home: string): Promise<void> | undefined {
  return inFlightRefreshes.get(modelRegistryCachePath(home));
}

function startBackgroundRefresh(
  cachePath: string,
  fetcher: () => Promise<string>,
  now: () => number,
): void {
  if (inFlightRefreshes.has(cachePath)) return;
  const task = (async () => {
    try {
      const body = await fetcher();
      if (body.trim() !== "" && existsSync(dirname(cachePath))) {
        const parsed = parseModelsDevRegistry(body);
        if (parsed.size > 0) writeCacheAtomic(cachePath, now(), parsed);
      }
    } catch {
      // keep serving the stale cache
    }
  })().finally(() => {
    inFlightRefreshes.delete(cachePath);
  });
  inFlightRefreshes.set(cachePath, task);
}

export function registryCacheExists(home: string): boolean {
  return existsSync(modelRegistryCachePath(home));
}

/**
 * The registry to price/size models with. Fresh cache returns immediately; stale cache returns
 * immediately while refreshing in the background (stale-while-revalidate). Only a missing cache
 * awaits `fetcher` (production only). Returns an empty registry when nothing is available —
 * callers then use the built-in tables.
 */
export async function loadModelRegistry(
  home: string,
  fetcher: (() => Promise<string>) | undefined,
  now: () => number = Date.now,
): Promise<ModelRegistry> {
  const cachePath = modelRegistryCachePath(home);
  const cached = readCache(home);
  const fresh = cached !== undefined && now() - cached.fetchedAt < REGISTRY_FRESH_MS;
  if (fresh) return cached.registry;
  if (cached !== undefined) {
    if (fetcher !== undefined) startBackgroundRefresh(cachePath, fetcher, now);
    return cached.registry;
  }
  if (fetcher !== undefined) {
    try {
      const body = await fetcher();
      if (body.trim() !== "") {
        const parsed = parseModelsDevRegistry(body);
        if (parsed.size > 0) {
          writeCacheAtomic(cachePath, now(), parsed);
          return parsed;
        }
      }
    } catch {
      // fall through to empty
    }
  }
  return new Map();
}
