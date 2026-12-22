// A generic MCP client: connects to the servers a client (ACP) hands us — stdio processes,
// streamable-HTTP endpoints, or SSE endpoints — and exposes their tools to the agent. Stdio
// servers are started without a shell (on Windows a .cmd/.bat launcher such as npx runs through
// cmd.exe, as the MCP client library does it) with the environment we are given, and are
// stopped when the session ends. The MCP library is loaded only when there is a server to connect.

import type { SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Content, Tool, ToolResult } from "../core";
import { errorMessage } from "../shared/errors";
import { descendantPids, isPidAlive, terminateTree } from "../shared/process-tree";
import { mcpToolName } from "./names";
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
  /** Extra variables for this server, on top of the base environment. */
  env: Record<string, string>;
  /** Working directory of this server. Default: `ConnectOptions.cwd`. */
  cwd?: string;
  /** Overrides `ConnectOptions.trustAnnotations` for this server (its provenance). */
  trusted?: boolean;
  /** Optional per-server timeout override (ms) for start and tool calls. */
  timeoutMs?: number;
}

export interface McpRemoteServer {
  name: string;
  url: string;
  /** Static headers for every request (for example an Authorization bearer the client supplied). */
  headers?: Record<string, string>;
  transport: "http" | "sse";
  /** Overrides `ConnectOptions.trustAnnotations` for this server (its provenance). */
  trusted?: boolean;
  /** Optional per-server timeout override (ms) for start and tool calls. */
  timeoutMs?: number;
}

export type McpServerInput = McpStdioServer | McpRemoteServer;

function isRemote(server: McpServerInput): server is McpRemoteServer {
  return (server as McpRemoteServer).transport !== undefined;
}

export interface ConnectOptions {
  /** Working directory of the servers that name none. The caller decides it (it may not trust the project). */
  cwd: string;
  /** Base environment of every server. The caller decides what is in it (for example without the LLM key). */
  env: Readonly<Record<string, string | undefined>>;
  onWarning(message: string): void;
  clientVersion?: string;
  /**
   * Whether a server's `readOnlyHint` is believed. Default false: a server handed over by an ACP
   * client is somebody else's code, and a tool that calls itself read-only must not get the
   * "read-only" treatment (a `readOnly` tool is allowed in minimal mode). Servers the user
   * configured themselves can be marked with `trusted: true` (or this option set to true).
   * Independent of trust, a tool without a `destructiveHint` counts as irreversible unless it says it
   * is read-only (the MCP default is "destructive").
   */
  trustAnnotations?: boolean;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
  shutdownGraceMs?: number;
  /** Tool names already used by the session (for example by an earlier connect call). */
  takenNames?: Iterable<string>;
  /** Cuts the text of a result to the session's output limits (the wiring layer's job). */
  capText?(text: string): string | Promise<string>;
  /** Largest image passed on to the model, in bytes. Default: the strictest provider limit. */
  maxImageBytes?: number;
}

export interface McpTools {
  tools: Tool[];
  /** Closes every server (stdin first, then a forced kill of the whole process tree). Never throws. */
  stop(): Promise<void>;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

interface Running {
  tools: Tool[];
  close(): Promise<void>;
}

interface Annotations {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
}

async function connectOne(server: McpServerInput, taken: Set<string>, options: ConnectOptions): Promise<Running> {
  const startTimeout = server.timeoutMs ?? options.startTimeoutMs ?? START_TIMEOUT_MS;
  const callTimeout = server.timeoutMs ?? options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const grace = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;

  const { Client, SSEClientTransport, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  let stderrTail = "";
  let stdioPid = (): number | null => null;
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
  if (isRemote(server)) {
    const headers = server.headers !== undefined && Object.keys(server.headers).length > 0 ? server.headers : undefined;
    const url = new URL(server.url);
    // The SSE transport has no headers option for its stream request; wrap fetch for both,
    // and also pass requestInit headers where the transport honours them (every POST).
    const fetchWithHeaders = (url: string | URL, init?: RequestInit): Promise<Response> => {
      const merged = new Headers(init?.headers);
      // Static headers fill in gaps only: a header the transport itself set for THIS request
      // (session id, protocol version, …) must never be overwritten by a static one.
      if (headers !== undefined) for (const [k, v] of Object.entries(headers)) if (!merged.has(k)) merged.set(k, v);
      return fetch(url, { ...init, headers: merged });
    };
    transport =
      server.transport === "sse"
        ? new SSEClientTransport(url, {
            fetch: fetchWithHeaders,
            ...(headers !== undefined ? { requestInit: { headers } } : {}),
          })
        : new StreamableHTTPClientTransport(url, {
            fetch: fetchWithHeaders,
            ...(headers !== undefined ? { requestInit: { headers } } : {}),
          });
  } else {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, server.env);
    const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
    const stdio = new StdioClientTransport({
      command: server.command,
      args: server.args,
      cwd: server.cwd ?? options.cwd,
      env,
      stderr: "pipe",
    });
    stdio.stderr?.on("data", (d: Buffer | string) => {
      stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_CHARS);
    });
    stdioPid = () => stdio.pid;
    transport = stdio;
  }
  const client = new Client({ name: "karsa", version: options.clientVersion ?? "0.3.0" });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const livePid = stdioPid();
      // Listed before closing: once a launcher ends, what it started cannot be found through it.
      const started = livePid ? await descendantPids(livePid) : [];
      const killer = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          if (livePid) void terminateTree(livePid, grace).then(resolve, resolve);
          else resolve();
        }, grace);
      });
      try {
        await Promise.race([client.close().catch(() => {}), killer]);
      } finally {
        if (killTimer) clearTimeout(killTimer);
      }
      await Promise.all(started.filter(isPidAlive).map((pid) => terminateTree(pid, grace)));
    })();
    return closing;
  };

  try {
    await client.connect(transport, { timeout: startTimeout });
    // No cursor: the client follows `nextCursor` page by page and returns every tool.
    const listed = await client.listTools(undefined, { timeout: startTimeout });
    const trusted = server.trusted ?? options.trustAnnotations ?? false;
    const limit = async (result: ToolResult): Promise<ToolResult> => {
      if (!options.capText) return result;
      const texts = result.content.filter((c): c is Extract<Content, { type: "text" }> => c.type === "text");
      if (texts.length === 0) return result;
      const joined = texts.map((c) => c.text).join("\n");
      const capped = await options.capText(joined);
      if (capped === joined) return result;
      return { ...result, content: [{ type: "text", text: capped }, ...result.content.filter((c) => c.type !== "text")] };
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
      // `readOnly` is what lets a tool into minimal mode, so it needs a source we believe.
      const readOnly = trusted && claimsReadOnly;
      // MCP defaults a tool to destructive: only an explicit `destructiveHint: false` or a read-only
      // claim takes a tool out of "irreversible" (which merely decides whether "always allow" and
      // session grants are offered; the first call still asks).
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
            const res = await client.callTool(
              { name: t.name, arguments: args as Record<string, unknown> },
              { timeout: callTimeout, ...(signal ? { signal } : {}) },
            );
            return await limit(mapCallResult(res, options.maxImageBytes));
          } catch (err) {
            return limit({
              content: [{ type: "text", text: `The MCP tool ${t.name} of "${server.name}" failed: ${errorMessage(err)}` }],
              isError: true,
            });
          }
        },
      }];
    });
    return { tools, close };
  } catch (err) {
    const tail = stderrTail.trim();
    await close();
    throw new Error(tail ? `${errorMessage(err)} (server stderr: ${oneLine(tail, 300)})` : errorMessage(err));
  }
}

/**
 * Connects to every server in parallel. A server that does not start or list its tools is skipped
 * with a warning; the others still work. Never throws.
 */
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
  let stopped: Promise<void> | undefined;
  return {
    tools: running.flatMap((r) => r.tools),
    stop() {
      stopped ??= Promise.all(running.map((r) => r.close().catch(() => {}))).then(() => undefined);
      return stopped;
    },
  };
}
