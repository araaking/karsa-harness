// A generic MCP client: connects to stdio, streamable-HTTP, or SSE servers, exposes their tools
// (optionally deferred behind `tool_search` + `mcp_call` when there are many), supports lazy
// single reconnect, frames untrusted results, and discovers optional resources/prompts.

import type { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Content, Tool, ToolResult } from "../core";
import { rankBm25 } from "../shared/bm25";
import { errorMessage } from "../shared/errors";
import { openManagedMcpClient } from "../shared/stdio-mcp";
import { frameUntrusted } from "../shared/untrusted";
import { mcpToolName } from "./names";
import { createMcpResourceTools, listServerPrompts, type McpPromptRef, type McpResourceServer } from "./resources";
import { mapCallResult } from "./result";

export const START_TIMEOUT_MS = 35_000;
export const CALL_TIMEOUT_MS = 60_000;
export const SHUTDOWN_GRACE_MS = 2_000;
export const MAX_DESCRIPTION_CHARS = 2_000;
export const MAX_SCHEMA_BYTES = 32 * 1024;
const STDERR_TAIL_CHARS = 1_000;
const SUMMARY_ARGS_CHARS = 120;

export interface McpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  trusted?: boolean;
  timeoutMs?: number;
}

export interface McpRemoteServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
  transport: "http" | "sse";
  trusted?: boolean;
  timeoutMs?: number;
}

export type McpServerInput = McpStdioServer | McpRemoteServer;

function isRemote(server: McpServerInput): server is McpRemoteServer {
  return (server as McpRemoteServer).transport !== undefined;
}

export interface ConnectOptions {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  onWarning(message: string): void;
  clientVersion?: string;
  trustAnnotations?: boolean;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
  shutdownGraceMs?: number;
  takenNames?: Iterable<string>;
  capText?(text: string): string | Promise<string>;
  maxImageBytes?: number;
  /** Frame tool outputs as untrusted external data (F1-12). Default true. */
  frameResults?: boolean;
  /** Warn inside untrusted frame on injection-like phrases. Default false. */
  injectionScan?: boolean;
  /** When enabled (`auto`), collapse large MCP tool sets into `tool_search` + `mcp_call` (F2-14). */
  deferred?: "off" | "auto";
  deferredThreshold?: number;
}

export interface McpTools {
  tools: Tool[];
  /** Raw (un-deferred) MCP tools, kept for permission checks by `mcp_call` and tests. */
  allTools?: Tool[];
  /** Optional MCP prompt descriptors (`/<server>:<prompt>`). */
  prompts?: McpPromptRef[];
  stop(): Promise<void>;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function looksDisconnected(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return /not connected|connection closed|closed|eof|broken pipe|epipe|transport/.test(msg);
}

interface Annotations {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
}

interface Running {
  tools: Tool[];
  prompts: McpPromptRef[];
  resourceServer?: McpResourceServer;
  close(): Promise<void>;
}

async function openTransportAndClient(server: McpServerInput, options: ConnectOptions, startTimeout: number, grace: number) {
  const { Client, SSEClientTransport, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const stdioMod = isRemote(server) ? undefined : await import("@modelcontextprotocol/client/stdio");
  return openManagedMcpClient<SSEClientTransport | StreamableHTTPClientTransport | StdioClientTransport, Client>({
    startTimeoutMs: startTimeout,
    shutdownGraceMs: grace,
    stderrTailChars: STDERR_TAIL_CHARS,
    createTransport: () => {
      if (isRemote(server)) {
        const headers = server.headers !== undefined && Object.keys(server.headers).length > 0 ? server.headers : undefined;
        const url = new URL(server.url);
        const fetchWithHeaders = (target: string | URL, init?: RequestInit): Promise<Response> => {
          const merged = new Headers(init?.headers);
          if (headers !== undefined) for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v);
          return fetch(target, { ...init, headers: merged });
        };
        const transport =
          server.transport === "sse"
            ? new SSEClientTransport(url, { fetch: fetchWithHeaders, ...(headers !== undefined ? { requestInit: { headers } } : {}) })
            : new StreamableHTTPClientTransport(url, { fetch: fetchWithHeaders, ...(headers !== undefined ? { requestInit: { headers } } : {}) });
        return { transport };
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
      Object.assign(env, server.env);
      const stdio = new stdioMod!.StdioClientTransport({
        command: server.command,
        args: server.args,
        cwd: server.cwd ?? options.cwd,
        env,
        stderr: "pipe",
      });
      return { transport: stdio, child: stdio };
    },
    createClient: () => new Client({ name: "karsa", version: options.clientVersion ?? "0.3.0" }),
    formatError: (err, tail) => (tail ? `${errorMessage(err)} (server stderr: ${oneLine(tail, 300)})` : errorMessage(err)),
  });
}

async function connectOne(server: McpServerInput, taken: Set<string>, options: ConnectOptions): Promise<Running> {
  const startTimeout = server.timeoutMs ?? options.startTimeoutMs ?? START_TIMEOUT_MS;
  const callTimeout = server.timeoutMs ?? options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const grace = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;

  let active = await openTransportAndClient(server, options, startTimeout, grace);
  let reconnecting: Promise<void> | undefined;
  let closedByCaller = false;

  const reconnectOnce = async (): Promise<void> => {
    if (closedByCaller) throw new Error("MCP server is closed.");
    if (!reconnecting) {
      reconnecting = (async () => {
        const old = active;
        await old.close().catch(() => {});
        active = await openTransportAndClient(server, options, startTimeout, grace);
      })().finally(() => {
        reconnecting = undefined;
      });
    }
    return reconnecting;
  };

  try {
    const listed = await active.client.listTools(undefined, { timeout: startTimeout });
    const caps = active.client.getServerCapabilities?.() as { resources?: unknown; prompts?: unknown } | undefined;
    const trusted = server.trusted ?? options.trustAnnotations ?? false;
    const frameResults = options.frameResults ?? true;

    const finalize = async (toolNameRaw: string, result: ToolResult): Promise<ToolResult> => {
      const texts = result.content.filter((c): c is Extract<Content, { type: "text" }> => c.type === "text");
      if (texts.length === 0) return result;
      let joined = texts.map((c) => c.text).join("\n");
      if (options.capText) joined = await options.capText(joined);
      if (frameResults) {
        joined = frameUntrusted(`mcp:${server.name}:${toolNameRaw}`, joined, { scan: options.injectionScan === true });
      }
      return { ...result, content: [{ type: "text", text: joined }, ...result.content.filter((c) => c.type !== "text")] };
    };

    const tools = listed.tools.flatMap((t): Tool[] => {
      const params = (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
      if (Buffer.byteLength(JSON.stringify(params), "utf8") > MAX_SCHEMA_BYTES) {
        options.onWarning(
          `MCP tool "${oneLine(t.name, 80)}" of "${server.name}" was skipped: its input schema is larger than ${MAX_SCHEMA_BYTES / 1024} KB.`,
        );
        return [];
      }
      const name = mcpToolName(server.name, t.name, taken);
      let description = `[MCP server "${server.name}"] ${t.description ?? t.title ?? t.name}`;
      if (description.length > MAX_DESCRIPTION_CHARS) description = `${description.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`;
      const annotations = (t.annotations ?? {}) as Annotations;
      const claimsReadOnly = annotations.readOnlyHint === true;
      const readOnly = trusted && claimsReadOnly;
      const irreversible = annotations.destructiveHint === true || (annotations.destructiveHint === undefined && !claimsReadOnly);

      return [{
        name,
        description,
        parameters: params,
        describe(args) {
          let shown = "";
          try {
            shown = JSON.stringify(args) ?? "";
          } catch {
            shown = "";
          }
          const full = `${server.name}: ${t.name}${shown && shown !== "{}" ? ` ${shown}` : ""}`;
          const summary = `${server.name}: ${t.name}${shown && shown !== "{}" ? ` ${oneLine(shown, SUMMARY_ARGS_CHARS)}` : ""}`;
          return { action: name, resource: name, summary, ...(summary !== full ? { detail: full } : {}) };
        },
        ...(irreversible ? { irreversible: true } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        async execute(_id, args, signal) {
          if (typeof args !== "object" || args === null || Array.isArray(args)) {
            return { content: [{ type: "text", text: "The arguments must be a JSON object." }], isError: true };
          }
          const callOnce = () =>
            active.client.callTool(
              { name: t.name, arguments: args as Record<string, unknown> },
              { timeout: callTimeout, ...(signal ? { signal } : {}) },
            );
          try {
            const res = await callOnce();
            return await finalize(t.name, mapCallResult(res, options.maxImageBytes));
          } catch (err) {
            if (!closedByCaller && looksDisconnected(err)) {
              try {
                await reconnectOnce();
                if (readOnly) {
                  const res = await callOnce();
                  return await finalize(t.name, mapCallResult(res, options.maxImageBytes));
                }
                return {
                  content: [{
                    type: "text",
                    text: `MCP server "${server.name}" restarted after losing its connection. Because "${t.name}" is not read-only it was NOT re-executed; retry if needed.`,
                  }],
                  isError: true,
                };
              } catch (reErr) {
                return finalize(t.name, {
                  content: [{ type: "text", text: `The MCP tool ${t.name} of "${server.name}" failed after reconnect attempt: ${errorMessage(reErr)}` }],
                  isError: true,
                });
              }
            }
            return finalize(t.name, {
              content: [{ type: "text", text: `The MCP tool ${t.name} of "${server.name}" failed: ${errorMessage(err)}` }],
              isError: true,
            });
          }
        },
      }];
    });

    const resourceServer: McpResourceServer | undefined = caps?.resources
      ? { name: server.name, client: active.client, callTimeoutMs: callTimeout }
      : undefined;
    const prompts = caps?.prompts
      ? await listServerPrompts(
          { name: server.name, client: active.client, callTimeoutMs: callTimeout },
          { injectionScan: options.injectionScan === true, ...(options.capText ? { capText: options.capText } : {}) },
        )
      : [];

    return {
      tools,
      prompts,
      ...(resourceServer ? { resourceServer } : {}),
      async close() {
        closedByCaller = true;
        await active.close();
      },
    };
  } catch (err) {
    const tail = active.stderrTail().trim();
    closedByCaller = true;
    await active.close();
    throw new Error(tail ? `${errorMessage(err)} (server stderr: ${oneLine(tail, 300)})` : errorMessage(err));
  }
}

/** Wraps a large MCP tool list behind `tool_search` + `mcp_call` using the shared BM25 ranker (F2-14). */
export function buildDeferredMcpTools(allTools: readonly Tool[]): Tool[] {
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const docs = allTools.map((t) => ({
    id: t.name,
    title: t.name,
    body: `${t.description} ${JSON.stringify(t.parameters)}`,
    payload: t,
  }));

  const searchTool: Tool = {
    name: "tool_search",
    readOnly: true,
    description: `Search ${allTools.length} deferred MCP tools by keyword and inspect matching names/schemas. Execute one via \`mcp_call\`.`,
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Keywords describing the desired tool." },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
    },
    async execute(_id, params): Promise<ToolResult> {
      const p = (params ?? {}) as { query?: unknown; limit?: unknown };
      if (typeof p.query !== "string" || p.query.trim() === "") {
        return { content: [{ type: "text", text: "Parameter `query` must be a non-empty string." }], isError: true };
      }
      const limit = typeof p.limit === "number" && Number.isInteger(p.limit) ? Math.min(20, Math.max(1, p.limit)) : 8;
      const hits = rankBm25(docs, p.query, { limit });
      if (hits.length === 0) {
        return { content: [{ type: "text", text: `No MCP tools matched "${p.query}".` }] };
      }
      const lines = hits.map((h) => `- ${h.payload.name}: ${h.payload.description}\n  parameters: ${JSON.stringify(h.payload.parameters)}`);
      return { content: [{ type: "text", text: lines.join("\n\n") }] };
    },
  };

  const callTool: Tool = {
    name: "mcp_call",
    description: "Invoke a deferred MCP tool discovered via `tool_search` by its exact tool name and arguments object.",
    parameters: {
      type: "object",
      required: ["name", "arguments"],
      properties: {
        name: { type: "string", description: "Exact MCP tool name returned by tool_search." },
        arguments: { type: "object", description: "Arguments object for that MCP tool." },
      },
    },
    describe(params) {
      const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
      const targetName = typeof p.name === "string" ? p.name : "";
      const target = byName.get(targetName);
      if (!target) {
        // Nothing known would run: judged as `mcp_call` itself, never as a tool that shares the name.
        const shown = oneLine(targetName, 80) || "?";
        return { action: "mcp_call", resource: shown, summary: `MCP call ${shown} (unknown tool)` };
      }
      const args = p.arguments ?? {};
      // `delegate` makes permissions judge this call as the target tool.
      return {
        ...(target.describe?.(args) ?? { action: target.name, resource: target.name, summary: `MCP call ${target.name}` }),
        delegate: {
          name: target.name,
          args,
          ...(target.irreversible ? { irreversible: true } : {}),
          ...(target.readOnly ? { readOnly: true } : {}),
        },
      };
    },
    async execute(id, params, signal, onUpdate): Promise<ToolResult> {
      const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof p.name !== "string") {
        return { content: [{ type: "text", text: "Parameter `name` must be a string." }], isError: true };
      }
      const target = byName.get(p.name);
      if (!target) {
        return { content: [{ type: "text", text: `Unknown deferred MCP tool: ${p.name}` }], isError: true };
      }
      return target.execute(id, p.arguments ?? {}, signal, onUpdate);
    },
  };

  return [searchTool, callTool];
}

export async function connectMcpServers(servers: readonly McpServerInput[], options: ConnectOptions): Promise<McpTools> {
  const taken = new Set<string>(options.takenNames);
  const results = await Promise.all(
    servers.map(async (server): Promise<Running | undefined> => {
      try {
        return await connectOne(server, taken, options);
      } catch (err) {
        options.onWarning(`MCP server "${server.name}" was skipped: ${errorMessage(err)}`);
        return undefined;
      }
    }),
  );
  const running = results.filter((r): r is Running => r !== undefined);
  const rawTools = running.flatMap((r) => r.tools);
  const resourceServers = running.flatMap((r) => (r.resourceServer ? [r.resourceServer] : []));
  const resourceTools = createMcpResourceTools(resourceServers, {
    ...(options.capText ? { capText: options.capText } : {}),
    ...(options.injectionScan !== undefined ? { injectionScan: options.injectionScan } : {}),
  });
  const prompts = running.flatMap((r) => r.prompts);
  const allTools = [...rawTools, ...resourceTools];
  const threshold = options.deferredThreshold ?? 20;
  const exposedTools =
    options.deferred === "auto" && rawTools.length >= threshold
      ? [...buildDeferredMcpTools(rawTools), ...resourceTools]
      : allTools;

  let stopped: Promise<void> | undefined;
  return {
    tools: exposedTools,
    allTools,
    ...(prompts.length > 0 ? { prompts } : {}),
    stop() {
      stopped ??= Promise.all(running.map((r) => r.close().catch(() => {}))).then(() => undefined);
      return stopped;
    },
  };
}
