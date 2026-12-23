// Optional `web_search` tool (F2-10): supports SearXNG or Brave Search APIs.
// Results are framed as untrusted external data and API keys are never echoed.

import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { readBodyCapped } from "../shared/capped-body";
import { errorMessage } from "../shared/errors";
import { checkPublicHost, createGuardedFetch, defaultLookup, type GuardedFetch, type HostLookup } from "../shared/netguard";
import { frameUntrusted } from "../shared/untrusted";
import { errorResult, textResult, validate } from "./util";

const schema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 400, description: "Search query." }),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
});

export interface WebSearchOptions {
  provider: "searxng" | "brave";
  searchUrl?: string;
  apiKey?: string;
  maxChars?: number;
  lookup?: HostLookup;
  fetch?: GuardedFetch;
  allowPrivateHosts?: boolean;
  injectionScan?: boolean;
}

export function createWebSearchTool(options: WebSearchOptions): Tool {
  const maxChars = options.maxChars ?? 16_000;
  const lookup = options.lookup ?? defaultLookup;
  const doFetch = options.fetch ?? createGuardedFetch({ lookup, allowPrivateHosts: options.allowPrivateHosts === true, caller: "web_search" });

  return {
    name: "web_search",
    readOnly: true,
    description: `Search the web using ${options.provider}. Returns titles, URLs, and snippets framed as untrusted external data.`,
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("web_search", schema, params);
      const q = v.ok ? v.value.query : "?";
      return { action: "web", resource: options.provider, summary: `Search web (${options.provider}): ${q}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("web_search", schema, params);
      if (!v.ok) return errorResult(v.error);
      const count = v.value.count ?? 5;
      const secret = options.apiKey ?? "";
      const scrub = (s: string) => (secret.length >= 4 ? s.split(secret).join("[REDACTED]") : s);

      let url: URL;
      const headers: Record<string, string> = { accept: "application/json" };
      if (options.provider === "searxng") {
        if (!options.searchUrl) return errorResult("web.search_url is required when web.search = \"searxng\".");
        url = new URL("/search", options.searchUrl);
        url.searchParams.set("q", v.value.query);
        url.searchParams.set("format", "json");
      } else {
        if (!secret) return errorResult("Brave Search API key env var is not set.");
        url = new URL("https://api.search.brave.com/res/v1/web/search");
        url.searchParams.set("q", v.value.query);
        url.searchParams.set("count", String(count));
        headers["x-subscription-token"] = secret;
      }

      if (!options.allowPrivateHosts) {
        const refused = await checkPublicHost(url, lookup, "web_search");
        if (refused) return errorResult(scrub(refused));
      }

      let res: Response;
      try {
        res = await doFetch(url, { redirect: "manual", headers, ...(signal ? { signal } : {}) });
      } catch (e) {
        return errorResult(scrub(`Search failed: ${errorMessage(e)}`));
      }
      if (!res.ok) return errorResult(scrub(`Search returned HTTP ${res.status}.`));
      let raw: string;
      try {
        raw = await readBodyCapped(res, 1024 * 1024);
      } catch (e) {
        return errorResult(scrub(`Failed reading search response: ${errorMessage(e)}`));
      }
      let lines: string[] = [];
      try {
        const json = JSON.parse(raw) as {
          results?: { title?: string; url?: string; content?: string }[];
          web?: { results?: { title?: string; url?: string; description?: string }[] };
        };
        const items =
          options.provider === "searxng"
            ? (json.results ?? []).slice(0, count).map((r) => ({ title: r.title ?? "", url: r.url ?? "", snippet: r.content ?? "" }))
            : (json.web?.results ?? []).slice(0, count).map((r) => ({ title: r.title ?? "", url: r.url ?? "", snippet: r.description ?? "" }));
        lines = items.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`);
      } catch {
        return errorResult("Search provider returned invalid JSON.");
      }
      const body = scrub(lines.length === 0 ? "No results." : lines.join("\n\n"));
      const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}\n[truncated]` : body;
      return textResult(frameUntrusted(`web_search:${options.provider}`, clipped, { scan: options.injectionScan === true }), {
        provider: options.provider,
        count: lines.length,
      });
    },
  };
}
