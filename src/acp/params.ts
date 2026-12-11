// Hand-written guards for the request params we use. A bad value is an invalid-params error
// (-32602) with a clear message, never a crash. Unknown extra fields and `_meta` are ignored.

import { isAbsolute } from "node:path";
import { invalidParams } from "./jsonrpc";

export type Params = Record<string, unknown>;

function isObject(v: unknown): v is Params {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `params` of a request: absent or null counts as `{}`; anything but an object is an error. */
export function asParams(params: unknown): Params {
  if (params === undefined || params === null) return {};
  if (!isObject(params)) throw invalidParams("params must be a JSON object.");
  return params;
}

export function reqString(p: Params, key: string): string {
  const v = p[key];
  if (typeof v !== "string" || v === "") throw invalidParams(`${key} is required and must be a non-empty string.`);
  return v;
}

/** A string, or `undefined` when absent or null. A value of another type is an error. */
export function optString(p: Params, key: string): string | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalidParams(`${key} must be a string.`);
  return v;
}

/** An absolute path (the spec requires one for `cwd`). */
export function absolutePath(value: string, key: string): string {
  if (!isAbsolute(value)) throw invalidParams(`${key} must be an absolute path (got "${value}").`);
  return value;
}

/** An optional array of absolute paths (`additionalDirectories`); absent counts as none. */
export function optAbsolutePaths(p: Params, key: string): string[] | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw invalidParams(`${key} must be an array of absolute path strings.`);
  }
  return (v as string[]).map((x) => absolutePath(x, key));
}

/** What a client tells us about an MCP server: stdio, streamable HTTP, or SSE. */
export type McpServerSpec =
  | { kind: "stdio"; name: string; command: string; args: string[]; env: Record<string, string> }
  | { kind: "http"; name: string; url: string; headers: Record<string, string> }
  | { kind: "sse"; name: string; url: string; headers: Record<string, string> }
  | { kind: "unsupported"; name: string; type: string };

function stringArray(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw invalidParams(`${what} must be an array of strings.`);
  return v as string[];
}

function parseEnv(v: unknown, what: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!Array.isArray(v)) throw invalidParams(`${what} must be an array of {name, value}.`);
  const out: Record<string, string> = {};
  for (const item of v) {
    if (!isObject(item) || typeof item.name !== "string" || typeof item.value !== "string") {
      throw invalidParams(`${what} entries must be objects with string name and value.`);
    }
    out[item.name] = item.value;
  }
  return out;
}

/** `mcpServers` of session/new, load and resume. Absent or null counts as none. */
export function parseMcpServers(v: unknown): McpServerSpec[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw invalidParams("mcpServers must be an array.");
  return v.map((raw, i): McpServerSpec => {
    if (!isObject(raw)) throw invalidParams(`mcpServers[${i}] must be an object.`);
    const name = raw.name;
    if (typeof name !== "string" || name === "") throw invalidParams(`mcpServers[${i}].name is required.`);
    const type = raw.type;
    if (type === "http" || type === "sse") {
      const url = raw.url;
      if (typeof url !== "string" || url === "") throw invalidParams(`mcpServers[${i}].url is required.`);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw invalidParams(`mcpServers[${i}].url is not a valid URL.`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw invalidParams(`mcpServers[${i}].url must be http(s).`);
      }
      return { kind: type, name, url, headers: parseEnv(raw.headers, `mcpServers[${i}].headers`) };
    }
    if (type !== undefined && type !== null && type !== "stdio") {
      return { kind: "unsupported", name, type: String(type) };
    }
    const command = raw.command;
    if (typeof command !== "string" || command === "") throw invalidParams(`mcpServers[${i}].command is required.`);
    return {
      kind: "stdio",
      name,
      command,
      args: stringArray(raw.args, `mcpServers[${i}].args`),
      env: parseEnv(raw.env, `mcpServers[${i}].env`),
    };
  });
}

/** The cursor of `session/list` is opaque to the client; ours is the base64 of `{"o": <offset>}`. */
export function encodeCursor(offset: number): string {
  return btoa(JSON.stringify({ o: offset }));
}

export function decodeCursor(cursor: string): number {
  try {
    const parsed: unknown = JSON.parse(atob(cursor));
    const o = isObject(parsed) ? parsed.o : undefined;
    if (typeof o === "number" && Number.isInteger(o) && o >= 0) return o;
  } catch {
    // fall through
  }
  throw invalidParams("The cursor is not valid.");
}
