// SSRF guard: decides which hosts outbound fetchers (`skill_manage import_url`, `web_fetch`) may
// reach. Loopback, link-local (cloud metadata at 169.254.169.254), private, shared (CGNAT),
// multicast, reserved and unspecified addresses are refused, both as literals and after DNS lookup.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** Resolves a host name to all of its addresses. */
export type HostLookup = (host: string) => Promise<string[]>;

export const defaultLookup: HostLookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

function parseIPv4(s: string): number[] | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out.push(n);
  }
  return out;
}

function parseIPv6(input: string): number[] | undefined {
  let s = input;
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  const dbl = s.indexOf("::");
  if (dbl !== -1 && s.indexOf("::", dbl + 1) !== -1) return undefined;
  const toGroups = (part: string): number[] | undefined => {
    if (part === "") return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (const [i, piece] of pieces.entries()) {
      if (i === pieces.length - 1 && piece.includes(".")) {
        const v4 = parseIPv4(piece);
        if (!v4) return undefined;
        groups.push(v4[0]! * 256 + v4[1]!, v4[2]! * 256 + v4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return undefined;
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };
  if (dbl === -1) {
    const g = toGroups(s);
    return g && g.length === 8 ? g : undefined;
  }
  const head = toGroups(s.slice(0, dbl));
  const tail = toGroups(s.slice(dbl + 2));
  if (!head || !tail || head.length + tail.length > 7) return undefined;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function blockedV4(o: readonly number[]): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a >= 224;
}

function blockedV6(h: readonly number[]): boolean {
  const g = h as [number, number, number, number, number, number, number, number];
  const v4 = (hi: number, lo: number) => blockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::, ::1 and IPv4-compatible
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4(g[6], g[7]); // IPv4-mapped
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return true; // IPv4-translated
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // local-use NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(g[6], g[7]); // NAT64
  if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local
  return (g[0] >> 8) === 0xff; // multicast
}

/** True for an address an outbound fetch must never reach. Unparseable input counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "");
  const kind = isIP(ip);
  if (kind === 4) {
    const o = parseIPv4(ip);
    return o === undefined || blockedV4(o);
  }
  if (kind === 6) {
    const h = parseIPv6(ip);
    return h === undefined || blockedV6(h);
  }
  return true;
}

/** `undefined` when the URL's host is public; otherwise the reason it is refused. */
export async function checkPublicHost(
  url: URL,
  lookup: HostLookup,
  caller = "import_url",
): Promise<string | undefined> {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const suffix = caller === "import_url" ? " Nothing was imported." : "";
  const refuse = `${host} is a private, loopback or link-local address (or resolves to one); ${caller} only fetches public hosts.${suffix}`;
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) return refuse;
  if (isIP(host) !== 0) return isBlockedAddress(host) ? refuse : undefined;
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (e) {
    return `Cannot resolve ${host}: ${e instanceof Error ? e.message : String(e)}.${suffix}`;
  }
  if (addresses.length === 0) return `Cannot resolve ${host}.${suffix}`;
  return addresses.some(isBlockedAddress) ? refuse : undefined;
}

export function checkImportHost(url: URL, lookup: HostLookup): Promise<string | undefined> {
  return checkPublicHost(url, lookup, "import_url");
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/**
 * A `lookup` for `node:http(s)` that resolves with `lookup` and refuses blocked addresses AT CONNECT
 * TIME to prevent DNS rebinding (public at check time, private at connect time).
 */
export function guardedLookup(lookup: HostLookup, allowPrivateHosts = false, caller = "import_url") {
  return (hostname: string, options: unknown, callback: LookupCallback): void => {
    const opts = (typeof options === "object" && options !== null ? options : {}) as { all?: boolean; family?: number };
    const family = typeof options === "number" ? options : opts.family;
    lookup(hostname).then(
      (addresses) => {
        const usable = addresses.filter((a) => (family === 4 || family === 6 ? isIP(a) === family : isIP(a) !== 0));
        if (usable.length === 0) return callback(Object.assign(new Error(`Cannot resolve ${hostname}`), { code: "ENOTFOUND" }), "", 4);
        if (!allowPrivateHosts && usable.some(isBlockedAddress)) {
          return callback(
            Object.assign(
              new Error(`${hostname} resolves to a private, loopback or link-local address; ${caller} only fetches public hosts`),
              { code: "EACCES" },
            ),
            "",
            4,
          );
        }
        if (opts.all) return callback(null, usable.map((a) => ({ address: a, family: isIP(a) })));
        callback(null, usable[0]!, isIP(usable[0]!));
      },
      (e: unknown) => callback(Object.assign(e instanceof Error ? e : new Error(String(e)), { code: "ENOTFOUND" }), "", 4),
    );
  };
}

/** A request with no redirect following and only a signal. */
export type GuardedFetch = (
  url: URL,
  init: { signal?: AbortSignal; redirect?: "manual"; headers?: Record<string, string> },
) => Promise<Response>;

export type ImportFetch = GuardedFetch;

/** `work`, but rejects when `signal` aborts even if the lookup, the fetch or the body ignores it. */
export function beforeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);
const SOCKET_TIMEOUT_MS = 30_000;

/**
 * GET over `node:http(s)` whose connection goes through `guardedLookup`. Redirects are returned,
 * never followed (the caller checks each hop). TLS verifies the certificate against the URL's host.
 */
export function createGuardedFetch(
  options: { lookup?: HostLookup; allowPrivateHosts?: boolean; caller?: string; timeoutMs?: number } = {},
): GuardedFetch {
  const caller = options.caller ?? "import_url";
  const timeoutMs = options.timeoutMs ?? SOCKET_TIMEOUT_MS;
  const lookup = guardedLookup(options.lookup ?? defaultLookup, options.allowPrivateHosts === true, caller);
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      if (init.signal?.aborted) return reject(new Error("aborted"));
      const request = url.protocol === "https:" ? httpsRequest : httpRequest;
      const headers: Record<string, string> = {
        "user-agent": "karsa",
        accept: "text/markdown, text/plain, text/html, */*",
        ...init.headers,
      };
      const req = request(
        url,
        { method: "GET", lookup: lookup as never, headers, timeout: timeoutMs },
        (res) => {
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
            else if (v !== undefined) resHeaders.set(k, v);
          }
          const status = res.statusCode ?? 502;
          let body: ReadableStream<Uint8Array> | null = null;
          if (NULL_BODY_STATUS.has(status)) res.resume();
          else {
            body = new ReadableStream<Uint8Array>({
              start(controller) {
                res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
                res.on("end", () => controller.close());
                res.on("error", (e) => controller.error(e));
              },
              cancel() {
                res.destroy();
              },
            });
          }
          resolve(new Response(body, { status: status < 200 || status > 599 ? 502 : status, headers: resHeaders }));
        },
      );
      const onAbort = () => req.destroy(new Error("aborted"));
      init.signal?.addEventListener("abort", onAbort, { once: true });
      req.on("timeout", () => req.destroy(new Error(`no response within ${timeoutMs / 1000} s`)));
      req.on("error", (e) => {
        init.signal?.removeEventListener("abort", onAbort);
        reject(e);
      });
      req.on("close", () => init.signal?.removeEventListener("abort", onAbort));
      req.end();
    });
}
