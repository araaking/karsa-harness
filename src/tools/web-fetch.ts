// SSRF-guarded `web_fetch` tool (F2-10): reuses `src/shared/netguard.ts` + `capped-body.ts`,
// converts HTML to plain text without extra dependencies, and frames output as untrusted data.

import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { readBodyCapped } from "../shared/capped-body";
import { errorMessage } from "../shared/errors";
import { checkPublicHost, createGuardedFetch, defaultLookup, type GuardedFetch, type HostLookup } from "../shared/netguard";
import { frameUntrusted } from "../shared/untrusted";
import { errorResult, textResult, validate } from "./util";

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 20_000;

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const schema = Type.Object({
  url: Type.String({ minLength: 1, description: "Public http:// or https:// URL to fetch." }),
  max_chars: Type.Optional(Type.Integer({ minimum: 500, maximum: 100_000 })),
});

export interface WebFetchOptions {
  maxChars?: number;
  lookup?: HostLookup;
  fetch?: GuardedFetch;
  allowPrivateHosts?: boolean;
  injectionScan?: boolean;
}

export function createWebFetchTool(options: WebFetchOptions = {}): Tool {
  const defaultMaxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const lookup = options.lookup ?? defaultLookup;
  const doFetch = options.fetch ?? createGuardedFetch({ lookup, allowPrivateHosts: options.allowPrivateHosts === true, caller: "web_fetch" });

  return {
    name: "web_fetch",
    readOnly: true,
    description: "Fetch a public http(s) URL and return its text content (HTML stripped). Private/loopback hosts and credentialed URLs are blocked.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("web_fetch", schema, params);
      const url = v.ok ? v.value.url : String((params as { url?: unknown } | null)?.url ?? "");
      let host = url;
      try {
        host = new URL(url).host;
      } catch {}
      return { action: "web", resource: host, summary: `Fetch ${host}`, detail: url };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("web_fetch", schema, params);
      if (!v.ok) return errorResult(v.error);
      const maxChars = v.value.max_chars ?? defaultMaxChars;

      let current: URL;
      try {
        current = new URL(v.value.url);
      } catch {
        return errorResult(`Invalid URL: ${v.value.url}`);
      }
      if (current.username || current.password) {
        return errorResult("Refused: URLs containing embedded credentials (user:pass@) are not allowed.");
      }
      if (current.protocol !== "http:" && current.protocol !== "https:") {
        return errorResult("Refused: only http:// and https:// URLs are allowed.");
      }

      let res: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!options.allowPrivateHosts) {
          const refused = await checkPublicHost(current, lookup, "web_fetch");
          if (refused) return errorResult(refused);
        }
        try {
          res = await doFetch(current, { redirect: "manual", ...(signal ? { signal } : {}) });
        } catch (e) {
          return errorResult(`Failed to fetch ${current.href}: ${errorMessage(e)}`);
        }
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          if (!loc) return errorResult(`Redirect (${res.status}) without Location header.`);
          if (hop === MAX_REDIRECTS) return errorResult(`Too many redirects (max ${MAX_REDIRECTS}).`);
          try {
            const next = new URL(loc, current);
            if (next.protocol !== "http:" && next.protocol !== "https:") {
              return errorResult(`Refused redirect to unsupported protocol: ${next.protocol}`);
            }
            if (next.username || next.password) {
              return errorResult("Refused redirect to URL containing credentials.");
            }
            current = next;
          } catch {
            return errorResult(`Invalid redirect Location: ${loc}`);
          }
          continue;
        }
        break;
      }
      if (!res) return errorResult("No response received.");
      if (!res.ok) return errorResult(`HTTP ${res.status} fetching ${current.href}.`);
      let raw: string;
      try {
        raw = await readBodyCapped(res, MAX_RESPONSE_BYTES);
      } catch (e) {
        return errorResult(`Failed reading body from ${current.href}: ${errorMessage(e)}`);
      }
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const plain = ct.includes("html") ? htmlToText(raw) : raw;
      const truncated = plain.length > maxChars;
      const clipped = truncated ? `${plain.slice(0, maxChars)}\n[truncated at ${maxChars} chars]` : plain;
      const framed = frameUntrusted(`web:${current.host}`, clipped, { scan: options.injectionScan === true });
      return textResult(framed, { url: current.href, status: res.status, truncated });
    },
  };
}
