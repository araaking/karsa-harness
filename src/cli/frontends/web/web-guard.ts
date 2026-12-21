// Request guard of the web UI: which Host / Origin may talk to it, the token, the security headers
// and the size-capped JSON body.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CliError } from "../../deps";

export const MAX_BODY_BYTES = 1_000_000;

/** Exactly `localhost`, `::1`, or a dotted IPv4 address in 127.0.0.0/8. A name that merely starts with `127.` is not. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h === "::1" || h === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return m !== null && m.slice(1).every((n) => Number(n) <= 255);
}

export function newToken(): string {
  return randomBytes(24).toString("base64url");
}

function tokenEquals(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The `?token=` query form is accepted ONLY where a browser cannot set a header: the event stream.
 * Every other API call needs the header.
 */
export function authorized(req: IncomingMessage, url: URL, token: string, allowQuery: boolean): boolean {
  const header = req.headers["x-karsa-token"];
  if (typeof header === "string" && tokenEquals(header, token)) return true;
  const query = url.searchParams.get("token");
  return allowQuery && query !== null && tokenEquals(query, token);
}

function changesState(method: string | undefined): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

/** Host and port must match. The scheme may differ: a TLS proxy in front sends an `https://` origin. */
function sameOrigin(origin: string, host: string): boolean {
  try {
    const { protocol, host: from } = new URL(origin);
    return (protocol === "http:" || protocol === "https:") && from === new URL(`${protocol}//${host}`).host;
  } catch {
    return false;
  }
}

/**
 * DNS-rebinding / CSRF check. On a loopback bind the Host header must name a loopback host. A
 * state-changing request must not be cross-site, and an Origin must be this server's own origin.
 */
export function targetAllowed(req: IncomingMessage, bindHost: string): boolean {
  const host = req.headers.host ?? "";
  if (isLoopbackHost(bindHost)) {
    const name = /^(\[[^\]]*\]|[^:[\]]*)(?::\d{1,5})?$/.exec(host)?.[1];
    if (name === undefined || !isLoopbackHost(name)) return false;
  }
  if (!changesState(req.method)) return true;
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  return origin === undefined || sameOrigin(origin, host);
}

/** A cross-site form cannot send this content type without a CORS preflight, which is never granted. */
export function contentTypeAllowed(req: IncomingMessage): boolean {
  if (!changesState(req.method)) return true;
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  return type === "application/json";
}

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
}

/** The page's policy: only its own inline script and style (by nonce) and calls to this server. */
export function pageCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new CliError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new CliError("request body is not valid JSON", 400);
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new CliError("request body must be a JSON object", 400);
  return v as Record<string, unknown>;
}
