// Model listing for setup: ask the provider which models it offers, so the user
// picks from a list instead of typing a model id from memory. Best-effort by
// design — callers fall back to typing the id when an endpoint has no listing.

import { errorMessage } from "../shared/errors";
import { defaultFetch, describeHttpError, type FetchFn } from "./http";

export type ModelsProvider = "openai-compat" | "anthropic";

const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2026-10-21";
export const LIST_MODELS_TIMEOUT_MS = 10_000;

function modelsUrl(provider: ModelsProvider, baseUrl: string | undefined): string {
  if (provider === "anthropic") {
    const base = (baseUrl ?? ANTHROPIC_DEFAULT_BASE).replace(/\/+$/, "");
    return base.endsWith("/v1") ? `${base}/models?limit=1000` : `${base}/v1/models?limit=1000`;
  }
  if (baseUrl === undefined || baseUrl.trim() === "") throw new Error("openai-compat needs a base URL to list models");
  return `${baseUrl.replace(/\/+$/, "")}/models`;
}

/** Ids from a `{ data: [{ id }] }` listing (both providers use this shape), deduplicated in order. */
function idsFrom(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    if (item !== null && typeof item === "object") {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === "string" && id !== "" && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/**
 * Lists the model ids a provider endpoint offers (`GET {base}/models`).
 * Throws with a readable, key-redacted message on network/HTTP/parse failure.
 */
export async function listModelIds(
  provider: ModelsProvider,
  baseUrl: string | undefined,
  apiKey: string,
  fetchFn: FetchFn = defaultFetch,
  timeoutMs: number = LIST_MODELS_TIMEOUT_MS,
): Promise<string[]> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (provider === "anthropic") {
    headers["anthropic-version"] = ANTHROPIC_VERSION;
    if (apiKey !== "") headers["x-api-key"] = apiKey;
  } else if (apiKey !== "") {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    // Never follow a redirect: it could carry the key to another host.
    res = await fetchFn(modelsUrl(provider, baseUrl), { method: "GET", headers, signal: controller.signal, redirect: "error" });
  } catch (e) {
    throw new Error(`Could not list models: ${errorMessage(e)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(await describeHttpError(res, [apiKey]));
  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    throw new Error("Could not list models: response was not JSON");
  }
  const data = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).data : undefined;
  return idsFrom(data);
}

/**
 * The status a key-check address answers this key with. The body is never read: it can quote the
 * request. Throws when there is no answer (network, time limit, redirect).
 */
export async function keyCheckStatus(
  url: string,
  apiKey: string,
  fetchFn: FetchFn = defaultFetch,
  timeoutMs: number = LIST_MODELS_TIMEOUT_MS,
): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: "application/json", authorization: `Bearer ${apiKey}` };
    // Never follow a redirect: it could carry the key to another host.
    const res = await fetchFn(url, { method: "GET", headers, signal: controller.signal, redirect: "error" });
    await res.body?.cancel().catch(() => {});
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}
