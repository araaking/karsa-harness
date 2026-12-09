// A generic stdio MCP client: connects to the servers a client (ACP) hands us and exposes their
// tools to the agent. Servers are started without a shell (on Windows a .cmd/.bat launcher such as npx runs through cmd.exe, as the MCP client library does it) with the environment we
// are given, and are stopped when the session ends.

import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Tool } from "../core";
import { mcpToolName } from "./names";
import { mapCallResult } from "./result";

export const START_TIMEOUT_MS = 35_000;
export const CALL_TIMEOUT_MS = 60_000;
export const SHUTDOWN_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 1_000;

export interface McpStdioServer {
  name: string;
  command: string;
  args: string[];
  /** Extra variables for this server, on top of the base environment. */
  env: Record<string, string>;
}

export interface ConnectOptions {
  /** Working directory of the servers (the session's). */
  cwd: string;
  /** Base environment of every server. The caller decides what is in it (for example without the LLM key). */
  env: Readonly<Record<string, string | undefined>>;
  onWarning(message: string): void;
  clientVersion?: string;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
  shutdownGraceMs?: number;
}

export interface McpTools {
  tools: Tool[];
  /** Closes every server (stdin first, then a forced kill of the whole process tree). Never throws. */
  stop(): Promise<void>;
}

/** Kills a process; on Windows the whole tree (a launcher such as npx or uv starts a child). */
function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    } else {
      process.kill(pid);
    }
  } catch {
    // already gone
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

async function connectOne(server: McpStdioServer, taken: Set<string>, options: ConnectOptions): Promise<Running> {
  const startTimeout = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const grace = options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, server.env);

  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args,
    cwd: options.cwd,
    env,
    stderr: "pipe",
  });
  let stderrTail = "";
  transport.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_CHARS);
  });
  const client = new Client({ name: "karsa", version: options.clientVersion ?? "0.3.0" });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const pid = transport.pid;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killer = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          if (pid) killTree(pid);
          resolve();
        }, grace);
      });
      try {
        await Promise.race([client.close().catch(() => {}), killer]);
      } finally {
        if (killTimer) clearTimeout(killTimer);
      }
    })();
    return closing;
  };

  try {
    await client.connect(transport, { timeout: startTimeout });
    const listed = await client.listTools(undefined, { timeout: startTimeout });
    const tools = listed.tools.map((t): Tool => {
      const name = mcpToolName(server.name, t.name, taken);
      const annotations = (t.annotations ?? {}) as Annotations;
      const params = (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
      return {
        name,
        description: `[MCP server "${server.name}"] ${t.description ?? t.title ?? t.name}`,
        parameters: params,
        describe(args) {
          let shown = "";
          try {
            shown = JSON.stringify(args) ?? "";
          } catch {
            shown = "";
          }
          return {
            action: name,
            resource: name,
            summary: `${server.name}: ${t.name}${shown && shown !== "{}" ? ` ${oneLine(shown, 120)}` : ""}`,
          };
        },
        ...(annotations.destructiveHint === true ? { irreversible: true } : {}),
        ...(annotations.readOnlyHint === true ? { readOnly: true } : {}),
        async execute(_id, args, signal) {
          if (typeof args !== "object" || args === null || Array.isArray(args)) {
            return { content: [{ type: "text", text: "The arguments must be a JSON object." }], isError: true };
          }
          try {
            const res = await client.callTool(
              { name: t.name, arguments: args as Record<string, unknown> },
              { timeout: callTimeout, ...(signal ? { signal } : {}) },
            );
            return mapCallResult(res);
          } catch (err) {
            return {
              content: [{ type: "text", text: `The MCP tool ${t.name} of "${server.name}" failed: ${messageOf(err)}` }],
              isError: true,
            };
          }
        },
      };
    });
    return { tools, close };
  } catch (err) {
    const tail = stderrTail.trim();
    await close();
    throw new Error(tail ? `${messageOf(err)} (server stderr: ${oneLine(tail, 300)})` : messageOf(err));
  }
}

/**
 * Connects to every server in parallel. A server that does not start or list its tools is skipped
 * with a warning; the others still work. Never throws.
 */
export async function connectMcpServers(servers: readonly McpStdioServer[], options: ConnectOptions): Promise<McpTools> {
  const taken = new Set<string>();
  const results = await Promise.all(
    servers.map(async (server): Promise<Running | undefined> => {
      try {
        return await connectOne(server, taken, options);
      } catch (err) {
        options.onWarning(`MCP server "${server.name}" was skipped: ${messageOf(err)}`);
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
