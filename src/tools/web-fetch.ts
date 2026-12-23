// SSRF-guarded `web_fetch` tool (F2-10): reuses `src/shared/netguard.ts` + `capped-body.ts`,
// converts HTML to plain text without extra dependencies, and frames output as untrusted data.

import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { readBodyCapped } from "../shared/capped-body";
import { errorMessage } from "../shared/errors";
import { beforeAbort, checkPublicHost, createGuardedFetch, defaultLookup, type GuardedFetch, type HostLookup } from "../shared/netguard";
import { defuseControlText, frameUntrusted } from "../shared/untrusted";
import { errorResult, textResult, validate } from "./util";

const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 20_000;
/** For one call: DNS, every redirect and the body. The socket's idle timeout alone lets a slow drip run for ever. */
const DEADLINE_MS = 60_000;

const BLOCK_TAG = /^(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)$/;
const RAW_TEXT_TAG = /^(?:script|style|noscript)$/;

/**
 * Drops tags, comments and script/style/noscript content in one pass. Every search starts where the
 * last one ended (no backtracking regex), so a hostile page costs linear time.
 */
function stripTags(html: string): string {
  const tag = /<\/?([a-zA-Z][^\s/<>]*)|<[!?/]/y;
  let out = "";
  let kept = 0; // start of the text not copied to `out` yet
  let from = 0;
  for (;;) {
    const open = html.indexOf("<", from);
    if (open === -1) break;
    from = open + 1;
    let end: number; // just past what is dropped here
    let gap = " ";
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 2);
      end = close === -1 ? -1 : close + 3;
    } else {
      tag.lastIndex = open;
      const found = tag.exec(html);
      if (!found) continue; // a bare "<" is text
      const close = html.indexOf(">", open + 1);
      if (close === -1) break; // no tag can end any more: the rest is text
      end = close + 1;
      const name = found[1]?.toLowerCase() ?? "";
      if (BLOCK_TAG.test(name)) gap = "\n";
      else if (html[open + 1] !== "/" && RAW_TEXT_TAG.test(name)) {
        const closing = new RegExp(`</${name}(?![a-z0-9-])`, "gi");
        closing.lastIndex = end;
        const match = closing.exec(html);
        const last = match ? html.indexOf(">", match.index) : -1;
        end = last === -1 ? -1 : last + 1;
      }
    }
    // An unclosed comment or script swallows the rest of the page, as in a browser.
    if (end === -1) return out + html.slice(kept, open);
    out += html.slice(kept, open) + gap;
    kept = from = end;
  }
  return out + html.slice(kept);
}

function htmlToText(html: string): string {
  return stripTags(html)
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
  /** Total time for one call. Default 60 s. */
  deadlineMs?: number;
}

export function createWebFetchTool(options: WebFetchOptions = {}): Tool {
  const defaultMaxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const lookup = options.lookup ?? defaultLookup;
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const doFetch = options.fetch ?? createGuardedFetch({ lookup, allowPrivateHosts: options.allowPrivateHosts === true, caller: "web_fetch" });

  return {
    name: "web_fetch",
    readOnly: true,
    description:
      "Fetch a public http(s) URL and return its text content (HTML stripped). Private/loopback hosts and credentialed URLs are blocked. A redirect to another host is not followed: call web_fetch with the new URL.",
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

      // The user approved this host; a redirect may not leave it.
      const approvedHost = current.host;
      const deadline = AbortSignal.timeout(deadlineMs);
      const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const why = (e: unknown) =>
        deadline.aborted ? `it took longer than ${deadlineMs / 1000} s` : stop.aborted ? "interrupted" : errorMessage(e);
      const refusal = async (url: URL) => (options.allowPrivateHosts ? undefined : checkPublicHost(url, lookup, "web_fetch"));

      let res: Response | undefined;
      let raw: string;
      try {
        for (let hop = 0; ; hop++) {
          const refused = await beforeAbort(refusal(current), stop);
          if (refused) return errorResult(refused);
          res = await beforeAbort(doFetch(current, { redirect: "manual", signal: stop }), stop);
          if (res.status < 300 || res.status >= 400) break;
          await res.body?.cancel().catch(() => {});
          const location = res.headers.get("location");
          if (!location) return errorResult(`Redirect (${res.status}) without Location header.`);
          if (hop === MAX_REDIRECTS) return errorResult(`Too many redirects (max ${MAX_REDIRECTS}).`);
          // The header is the server's text: it is never echoed unless it parses as a URL.
          if (!URL.canParse(location, current.href)) return errorResult(`Refused redirect (${res.status}): the Location header is not a URL.`);
          const next = new URL(location, current);
          if (next.protocol !== "http:" && next.protocol !== "https:") {
            return errorResult(`Refused redirect to unsupported protocol: ${next.protocol}`);
          }
          if (next.username || next.password) return errorResult("Refused redirect to URL containing credentials.");
          if (next.host !== approvedHost) {
            const refusedNext = await beforeAbort(refusal(next), stop);
            if (refusedNext) return errorResult(refusedNext);
            return errorResult(
              `Not followed: ${current.host} redirects (HTTP ${res.status}) to another host. ` +
                `To fetch it, call web_fetch with this URL (its host needs its own approval): ${defuseControlText(next.href.slice(0, 2000))}`,
            );
          }
          current = next;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return errorResult(`HTTP ${res.status} fetching ${current.href}.`);
        }
        raw = await beforeAbort(readBodyCapped(res, MAX_RESPONSE_BYTES), stop);
      } catch (e) {
        // Drops the connection: a body refused for its declared size would otherwise still download.
        await res?.body?.cancel().catch(() => {});
        return errorResult(`Failed to fetch ${current.href}: ${why(e)}`);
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
