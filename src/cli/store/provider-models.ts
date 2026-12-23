// `<home>/cache/provider-models.json`: what each provider endpoint answered to "which models do you
// have?". Entries are keyed by a hash of the endpoint, so a URL that holds a credential is not stored.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { providerModelsCachePath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";

export interface ProviderModels {
  fetchedAt: number;
  models: string[];
}

type Entries = Record<string, ProviderModels>;

const keyOf = (endpoint: string): string => createHash("sha256").update(endpoint).digest("hex").slice(0, 24);

function readEntries(home: string): Entries {
  try {
    const parsed = JSON.parse(readFileSync(providerModelsCachePath(home), "utf8")) as { entries?: unknown };
    return typeof parsed.entries === "object" && parsed.entries !== null ? (parsed.entries as Entries) : {};
  } catch {
    return {};
  }
}

export function readProviderModels(home: string, endpoint: string): ProviderModels | undefined {
  const entry = readEntries(home)[keyOf(endpoint)];
  if (typeof entry?.fetchedAt !== "number" || !Array.isArray(entry.models)) return undefined;
  return { fetchedAt: entry.fetchedAt, models: entry.models.filter((m): m is string => typeof m === "string") };
}

export function writeProviderModels(home: string, endpoint: string, value: ProviderModels): void {
  try {
    const entries = { ...readEntries(home), [keyOf(endpoint)]: value };
    atomicWriteFileSync(providerModelsCachePath(home), JSON.stringify({ version: 1, entries }), { dirMode: 0o700 });
  } catch {
    // the cache is optional
  }
}
