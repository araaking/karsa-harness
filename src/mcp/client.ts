// A generic MCP client: connects to stdio, streamable-HTTP, or SSE servers, exposes their tools
// (optionally deferred behind `tool_search` + `mcp_call` when there are many), restarts a lost
// connection (lazily, bounded), frames untrusted results, and discovers optional resources/prompts.

import { createHash } from "node:crypto";
import type { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Content, Tool, ToolResult } from "../core";
import { rankBm25 } from "../shared/bm25";
import { errorMessage } from "../shared/errors";
import { createLink, NotRepeatedError, type Link } from "../shared/reconnect";
import { openManagedMcpClient, sdkLogger } from "../shared/stdio-mcp";
import { frameUntrusted } from "../shared/untrusted";
import { mcpToolName } from "./names";
import type { McpPool, Poolable } from "./pool";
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
  /** Sessions of one process may use one connection, when `ConnectOptions.pool` is given. */
  shared?: boolean;
}

export interface McpRemoteServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
  transport: "http" | "sse";
  trusted?: boolean;
  timeoutMs?: number;
  /** Sessions of one process may use one connection, when `ConnectOptions.pool` is given. */
  shared?: boolean;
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
  /** Restarts of a lost server connection per session, and the first backoff wait. */
  reconnect?: { max?: number; backoffMs?: number };
  /** Where the connections of `shared` servers live. Without it every server is this session's own. */
  pool?: McpServerPool;
}

/** One started server: what its sessions share. The tools are made for each session anew. */
export interface McpServerConnection extends Poolable {
  link: Link<OpenedServer>;
  tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
  capabilities: { resources?: unknown; prompts?: unknown } | undefined;
  stderrTail(): string;
}

export type McpServerPool = McpPool<McpServerConnection>;

export interface McpTools {
  tools: Tool[];
  /** Raw (un-deferred) MCP tools, kept for permission checks by `mcp_call` and tests. */
  allTools?: Tool[];
  /** The servers' own tools and resource servers, so `mergeMcpTools` can combine two sets. */
  mcpTools?: Tool[];
  resourceServers?: McpResourceServer[];
  /** Optional MCP prompt descriptors (`/<server>:<prompt>`). */
  prompts?: McpPromptRef[];
  stop(): Promise<void>;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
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

async function openTransportAndClient(server: McpServerInput, options: Pick<ConnectOptions, "cwd" | "env" | "onWarning" | "clientVersion">, startTimeout: number, grace: number) {
  const { Client, SSEClientTransport, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const stdioMod = isRemote(server) ? undefined : await import("@modelcontextprotocol/client/stdio");
  const opened = await openManagedMcpClient<SSEClientTransport | StreamableHTTPClientTransport | StdioClientTransport, Client>({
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
    createClient: () =>
      new Client(
        { name: "karsa", version: options.clientVersion ?? "0.3.0" },
        { logger: sdkLogger((m) => options.onWarning(`MCP server "${server.name}": ${m}`)) },
      ),
    formatError: (err, tail) => (tail ? `${errorMessage(err)} (server stderr: ${oneLine(tail, 300)})` : errorMessage(err)),
  });
  return { ...opened, lost: (): boolean => opened.client.transport === undefined };
}

type OpenedServer = Awaited<ReturnType<typeof openTransportAndClient>>;

const withTail = (err: unknown, tail: string): Error =>
  new Error(tail ? `${errorMessage(err)} (server stderr: ${oneLine(tail, 300)})` : errorMessage(err));

/** What starting a server depends on, besides the server itself. */
type StartOptions = Pick<ConnectOptions, "cwd" | "env" | "onWarning" | "clientVersion" | "startTimeoutMs" | "shutdownGraceMs" | "reconnect">;

/** Starts (or connects to) a server and asks for its tools. */
async function openServer(server: McpServerInput, options: StartOptions): Promise<McpServerConnection> {
  const startTimeout = server.timeoutMs ?? options.startTimeoutMs ?? START_TIMEOUT_MS;
  const grace = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  const open = () => openTransportAndClient(server, options, startTimeout, grace);
  const first = await open();
  const link = createLink(first, open, {
    label: `MCP server "${server.name}"`,
    ...(options.reconnect?.max !== undefined ? { maxReconnects: options.reconnect.max } : {}),
    ...(options.reconnect?.backoffMs !== undefined ? { backoffMs: options.reconnect.backoffMs } : {}),
  });

  try {
    const { tools } = await first.client.listTools(undefined, { timeout: startTimeout });
    const capabilities = first.client.getServerCapabilities?.() as McpServerConnection["capabilities"];
    return { link, tools, capabilities, stderrTail: () => first.stderrTail().trim(), close: () => link.close(), spent: () => link.spent() };
  } catch (err) {
    const tail = first.stderrTail().trim();
    await link.close();
    throw withTail(err, tail);
  }
}

/** Everything that makes two sessions' connections to a server the same one. Hashed: it holds keys and tokens. */
function poolKey(server: McpServerInput, options: StartOptions): string {
  const start = isRemote(server) ? {} : { cwd: server.cwd ?? options.cwd, env: options.env };
  const parts = JSON.stringify([server, start, options.startTimeoutMs, options.shutdownGraceMs, options.clientVersion, options.reconnect]);
  return createHash("sha256").update(parts).digest("hex");
}

/** The session's own connection, or its share of a common one. */
async function connectionFor(server: McpServerInput, options: ConnectOptions): Promise<{ connection: McpServerConnection; release(): Promise<void> }> {
  const { pool } = options;
  if (server.shared && pool) {
    // It outlives this session, so it is given nothing of it.
    const { cwd, env, clientVersion, startTimeoutMs, shutdownGraceMs, reconnect } = options;
    const start = { cwd, env, clientVersion, startTimeoutMs, shutdownGraceMs, reconnect, onWarning: pool.onWarning } as StartOptions;
    return pool.acquire(poolKey(server, start), () => openServer(server, start));
  }
  const connection = await openServer(server, options);
  return { connection, release: () => connection.close() };
}

async function connectOne(server: McpServerInput, taken: Set<string>, options: ConnectOptions): Promise<Running> {
  const callTimeout = server.timeoutMs ?? options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const { connection, release } = await connectionFor(server, options);
  const { link, capabilities: caps } = connection;
  try {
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

    const tools = connection.tools.flatMap((t): Tool[] => {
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
          try {
            // Only a read-only call may run a second time on a restarted server.
            const res = await link.call(
              (c) =>
                c.client.callTool(
                  { name: t.name, arguments: args as Record<string, unknown> },
                  { timeout: callTimeout, ...(signal ? { signal } : {}) },
                ),
              { retry: readOnly, ...(signal ? { signal } : {}) },
            );
            return await finalize(t.name, mapCallResult(res, options.maxImageBytes));
          } catch (err) {
            if (err instanceof NotRepeatedError) {
              return {
                content: [{
                  type: "text",
                  text: `MCP server "${server.name}" restarted after losing its connection. Because "${t.name}" is not read-only it was NOT re-executed; retry if needed.`,
                }],
                isError: true,
              };
            }
            return finalize(t.name, {
              content: [{ type: "text", text: `The MCP tool ${t.name} of "${server.name}" failed: ${errorMessage(err)}` }],
              isError: true,
            });
          }
        },
      }];
    });

    // Reads go to whatever connection is live, so they survive a restart.
    const reader: McpResourceServer = {
      name: server.name,
      callTimeoutMs: callTimeout,
      request: (read, signal) => link.call((c) => read(c.client), { retry: true, ...(signal ? { signal } : {}) }),
    };
    const prompts = caps?.prompts
      ? await listServerPrompts(reader, {
          injectionScan: options.injectionScan === true,
          ...(options.capText ? { capText: options.capText } : {}),
        })
      : [];

    return {
      tools,
      prompts,
      ...(caps?.resources ? { resourceServer: reader } : {}),
      close: release,
    };
  } catch (err) {
    const tail = connection.stderrTail();
    await release();
    throw withTail(err, tail);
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
  const mcpTools = running.flatMap((r) => r.tools);
  const resourceServers = running.flatMap((r) => (r.resourceServer ? [r.resourceServer] : []));
  const prompts = running.flatMap((r) => r.prompts);

  let stopped: Promise<void> | undefined;
  return {
    ...exposeTools(mcpTools, resourceServers, options),
    ...(prompts.length > 0 ? { prompts } : {}),
    stop() {
      stopped ??= Promise.all(running.map((r) => r.close().catch(() => {}))).then(() => undefined);
      return stopped;
    },
  };
}

export type ExposeOptions = Pick<ConnectOptions, "capText" | "injectionScan" | "deferred" | "deferredThreshold">;

/** What the model is offered: the servers' tools (deferred when there are many) and one pair of resource tools. */
function exposeTools(
  mcpTools: Tool[],
  resourceServers: McpResourceServer[],
  options: ExposeOptions,
): Required<Pick<McpTools, "tools" | "allTools" | "mcpTools" | "resourceServers">> {
  const resourceTools = createMcpResourceTools(resourceServers, {
    ...(options.capText ? { capText: options.capText } : {}),
    ...(options.injectionScan !== undefined ? { injectionScan: options.injectionScan } : {}),
  });
  const allTools = [...mcpTools, ...resourceTools];
  const threshold = options.deferredThreshold ?? 20;
  const tools =
    options.deferred === "auto" && mcpTools.length >= threshold
      ? [...buildDeferredMcpTools(mcpTools), ...resourceTools]
      : allTools;
  return { tools, allTools, mcpTools, resourceServers };
}

/**
 * Several connected sets (the configured servers, and the ones an ACP client handed over) as one:
 * one `tool_search`/`mcp_call`, one pair of resource tools over every server, all the prompts.
 */
export function mergeMcpTools(
  sets: readonly McpTools[],
  options: ExposeOptions & Pick<ConnectOptions, "onWarning" | "takenNames">,
): McpTools {
  const taken = new Set<string>(options.takenNames);
  const mcpTools = sets
    .flatMap((s) => s.mcpTools ?? s.tools)
    .filter((t) => {
      if (!taken.has(t.name)) return taken.add(t.name), true;
      options.onWarning(`MCP tool "${t.name}" was skipped: the session already has a tool with that name.`);
      return false;
    });
  const prompts = sets.flatMap((s) => s.prompts ?? []);
  return {
    ...exposeTools(mcpTools, sets.flatMap((s) => s.resourceServers ?? []), options),
    ...(prompts.length > 0 ? { prompts } : {}),
    async stop() {
      await Promise.all(sets.map((s) => s.stop().catch(() => {})));
    },
  };
}
