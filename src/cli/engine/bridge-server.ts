// Karsa's own MCP server, named `karsa`, for an external engine: the permission prompt tool (claude-cli),
// Karsa's memory tools and the configured [mcp] servers' tools. Karsa connects those itself, so their
// secrets and headers stay inside Karsa. Streamable HTTP with plain JSON answers, on 127.0.0.1 only,
// under a random path and a bearer token.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Content, Tool } from "../../core";
import { errorMessage } from "../../shared/errors";
import { isRecord } from "../../shared/is-record";

export const BRIDGE_SERVER_NAME = "karsa";
export const PERMISSION_TOOL = "permission_prompt";
/** Full name of the permission prompt tool as Claude sees it. */
export const PERMISSION_TOOL_FULL = `mcp__${BRIDGE_SERVER_NAME}__${PERMISSION_TOOL}`;

/** Claude shows `mcp__karsa__<name>`, and a model API accepts at most 64 characters. */
const MAX_NAME = 64 - `mcp__${BRIDGE_SERVER_NAME}__`.length;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface BridgeOptions {
  tools: readonly Tool[];
  /** Karsa's version, in `serverInfo`. */
  version: string;
  /** Answers the permission prompt tool; without it the tool is not offered. */
  permission?: ((args: Record<string, unknown>, signal: AbortSignal) => Promise<object>) | undefined;
  /** Why a tool may not run now (the emergency stop). */
  blocked?: ((tool: Tool, args: unknown) => string | undefined) | undefined;
  redact?: ((text: string) => string) | undefined;
  /** The running turn's abort signal: its open questions and tool calls end with it. */
  turnSignal?: (() => AbortSignal | undefined) | undefined;
  maxBodyBytes?: number;
}

export interface Bridge {
  url: string;
  headers: Record<string, string>;
  /** Karsa's tools offered here, by the name Claude sees (`mcp__karsa__<name>`). */
  tools: ReadonlyMap<string, Tool>;
  close(): Promise<void>;
}

/** The name a tool has on this server: an MCP tool loses Karsa's `mcp__` prefix, a long name is cut. */
export function bridgedName(name: string): string {
  const plain = name.replace(/^mcp__/, "").replace(/[^A-Za-z0-9_-]/g, "_");
  if (plain.length <= MAX_NAME) return plain;
  return `${plain.slice(0, MAX_NAME - 9)}_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

function toolsByName(tools: readonly Tool[]): Map<string, Tool> {
  const out = new Map<string, Tool>();
  for (const tool of tools) {
    const base = bridgedName(tool.name);
    let name = base;
    for (let n = 2; name === PERMISSION_TOOL || out.has(name); n++) name = `${base.slice(0, MAX_NAME - 4)}_${n}`;
    out.set(name, tool);
  }
  return out;
}

const PERMISSION_SPEC = {
  name: PERMISSION_TOOL,
  description: "Karsa's permission prompt. Only the permission system of the CLI calls it, never the model.",
  inputSchema: {
    type: "object",
    properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
    required: ["tool_name"],
    additionalProperties: true,
  },
};

function mcpContent(content: readonly Content[], redact: (t: string) => string): object[] {
  return content.flatMap((c): object[] => {
    if (c.type === "text") return [{ type: "text", text: redact(c.text) }];
    if (c.type === "image") return [{ type: "image", data: c.data, mimeType: c.mediaType }];
    return [];
  });
}

function reply(res: ServerResponse, status: number, body?: unknown, closeConnection = false): void {
  if (res.headersSent || res.destroyed) return;
  const headers: Record<string, string> = {};
  if (closeConnection) headers.connection = "close";
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  headers["content-type"] = "application/json";
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

/** The body, or `undefined` as soon as it exceeds `max` (pauses the stream immediately instead of draining it). */
function readBody(req: IncomingMessage, max: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      size += chunk.length;
      if (size > max) {
        settled = true;
        req.off("data", onData);
        req.pause();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function startBridge(o: BridgeOptions): Promise<Bridge> {
  const tools = toolsByName(o.tools);
  const token = randomBytes(32).toString("base64url");
  const path = `/mcp/${randomBytes(24).toString("base64url")}`;
  const expected = Buffer.from(`Bearer ${token}`);
  const redact = o.redact ?? ((t: string) => t);
  const running = new Map<string | number, AbortController>();
  const all = new Set<AbortController>();
  let calls = 0;
  let hosts: string[] = [];

  async function callTool(params: Record<string, unknown>, signal: AbortSignal): Promise<object | string> {
    const name = typeof params.name === "string" ? params.name : "";
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (name === PERMISSION_TOOL && o.permission) {
      let answer: object;
      try {
        answer = await o.permission(args, signal);
      } catch (e) {
        answer = { behavior: "deny", message: `Karsa could not answer this permission request: ${redact(errorMessage(e))}` };
      }
      // Exactly one text block and no structuredContent, or Claude cannot read the answer.
      return { content: [{ type: "text", text: JSON.stringify(answer) }] };
    }
    const tool = tools.get(name);
    if (!tool) return `Unknown tool: ${name}`;
    const blocked = o.blocked?.(tool, args);
    if (blocked !== undefined) return { content: [{ type: "text", text: redact(blocked) }], isError: true };
    try {
      const result = await tool.execute(`engine_${++calls}`, args, signal);
      return { content: mcpContent(result.content, redact), ...(result.isError ? { isError: true } : {}) };
    } catch (e) {
      return { content: [{ type: "text", text: redact(errorMessage(e)) }], isError: true };
    }
  }

  function toolList(): object[] {
    const own = [...tools].map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: t.parameters,
      ...(t.readOnly === true ? { annotations: { readOnlyHint: true } } : {}),
    }));
    return o.permission ? [PERMISSION_SPEC, ...own] : own;
  }

  async function rpc(msg: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const id = msg.id as string | number;
    const params = isRecord(msg.params) ? msg.params : {};
    const answer = (result: unknown) => reply(res, 200, { jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => reply(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return answer({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: BRIDGE_SERVER_NAME, version: o.version },
        });
      }
      case "ping":
        return answer({});
      case "tools/list":
        return answer({ tools: toolList() });
      case "tools/call": {
        const controller = new AbortController();
        const turn = o.turnSignal?.();
        const signal = turn ? AbortSignal.any([controller.signal, turn]) : controller.signal;
        running.set(id, controller);
        all.add(controller);
        // The client gave up (Claude was interrupted): the question or the tool must not stay open.
        res.on("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        try {
          const result = await callTool(params, signal);
          return typeof result === "string" ? fail(-32602, result) : answer(result);
        } finally {
          running.delete(id);
          all.delete(controller);
        }
      }
      default:
        return fail(-32601, `Method not found: ${String(msg.method)}`);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS rebinding: only our own address, and never a browser page.
    if (!hosts.includes(req.headers.host ?? "") || req.headers.origin !== undefined) return reply(res, 403);
    if (req.url !== path) return reply(res, 404);
    const given = Buffer.from(req.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(res, 401);
    if (req.method !== "POST") return reply(res, 405);
    if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return reply(res, 415);
    const body = await readBody(req, o.maxBodyBytes ?? MAX_BODY_BYTES);
    if (body === undefined) {
      res.once("finish", () => {
        if (!req.destroyed) req.destroy();
      });
      return reply(res, 413, undefined, true);
    }
    let msg: unknown;
    try {
      msg = JSON.parse(body);
    } catch {
      return reply(res, 400);
    }
    if (!isRecord(msg) || msg.jsonrpc !== "2.0") return reply(res, 400);
    if (msg.method === "notifications/cancelled" && isRecord(msg.params)) {
      const reqId = msg.params.requestId;
      if (typeof reqId === "string" || typeof reqId === "number") running.get(reqId)?.abort();
    }
    // Notifications and responses get no answer.
    if (msg.id === undefined || msg.id === null || typeof msg.method !== "string") return reply(res, 202);
    if (typeof msg.id !== "string" && typeof msg.id !== "number") return reply(res, 400);
    await rpc(msg, res);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => reply(res, 500));
  });
  // A permission question can wait for the user for hours.
  server.requestTimeout = 0;
  server.timeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Karsa's MCP server has no address");
  hosts = [`127.0.0.1:${address.port}`, `localhost:${address.port}`];

  return {
    url: `http://127.0.0.1:${address.port}${path}`,
    headers: { authorization: `Bearer ${token}` },
    tools: new Map([...tools].map(([name, tool]) => [`mcp__${BRIDGE_SERVER_NAME}__${name}`, tool])),
    async close() {
      for (const c of all) c.abort();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
