// One stdio MCP connection for the memory providers: connect, list the tools, close without leaving
// the server (or what it started) behind. The SDK is loaded only when a server is really started.

import type { Client } from "@modelcontextprotocol/client";
import { DEFAULT_STDIO_SHUTDOWN_GRACE_MS, openManagedMcpClient, sdkLogger } from "../shared/stdio-mcp";

const STDERR_TAIL_CHARS = 2_000;

export interface StdioMcpOptions {
  command: string;
  args: string[];
  cwd: string;
  /** The whole environment of the child. */
  env: Record<string, string>;
  startTimeoutMs: number;
  /** Receives the SDK client's own warnings. */
  onWarning?: (message: string) => void;
}

export interface StdioMcp {
  client: Client;
  tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
  /** Closes the client (ends the child's stdin), then ends whatever is left of its process tree. */
  close(): Promise<void>;
  /** The transport is gone (the server ended or closed its output). */
  lost(): boolean;
}

/** Throws with the tail of the server's stderr when it cannot connect or list its tools. */
export async function openStdioMcp(options: StdioMcpOptions): Promise<StdioMcp> {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const result = await openManagedMcpClient({
    startTimeoutMs: options.startTimeoutMs,
    shutdownGraceMs: DEFAULT_STDIO_SHUTDOWN_GRACE_MS,
    stderrTailChars: STDERR_TAIL_CHARS,
    createTransport: () => {
      const transport = new StdioClientTransport({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        stderr: "pipe",
      });
      return { transport, child: transport };
    },
    createClient: () => new Client({ name: "karsa", version: "0.4.0" }, { logger: sdkLogger(options.onWarning) }),
    // No cursor: the client follows `nextCursor` page by page and returns every tool.
    afterConnect: (client) => client.listTools(undefined, { timeout: options.startTimeoutMs }),
  });
  const lost = (): boolean => result.client.transport === undefined;
  return { client: result.client, tools: result.value.tools, close: result.close, lost };
}
