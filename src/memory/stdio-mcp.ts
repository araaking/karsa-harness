// One stdio MCP connection for the memory providers: connect, list the tools, close without leaving
// the server (or what it started) behind. The SDK is loaded only when a server is really started.

import type { Client } from "@modelcontextprotocol/client";
import { errorMessage } from "../shared/errors";
import { treeCloser } from "../shared/process-tree";

const SHUTDOWN_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 2_000;

export interface StdioMcpOptions {
  command: string;
  args: string[];
  cwd: string;
  /** The whole environment of the child. */
  env: Record<string, string>;
  startTimeoutMs: number;
}

export interface StdioMcp {
  client: Client;
  tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
  /** Closes the client (ends the child's stdin), then ends whatever is left of its process tree. */
  close(): Promise<void>;
}

/** Throws with the tail of the server's stderr when it cannot connect or list its tools. */
export async function openStdioMcp(options: StdioMcpOptions): Promise<StdioMcp> {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    stderr: "pipe",
  });
  let stderrTail = "";
  transport.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_CHARS);
  });
  const client = new Client({ name: "karsa", version: "0.4.0" });

  const close = treeCloser(transport, () => client.close(), SHUTDOWN_GRACE_MS);

  try {
    await client.connect(transport, { timeout: options.startTimeoutMs });
    // No cursor: the client follows `nextCursor` page by page and returns every tool.
    const listed = await client.listTools(undefined, { timeout: options.startTimeoutMs });
    return { client, tools: listed.tools, close };
  } catch (e) {
    const tail = stderrTail.trim();
    await close();
    const msg = errorMessage(e);
    throw new Error(tail ? `${msg}\n--- server stderr (last ${STDERR_TAIL_CHARS} chars) ---\n${tail}` : msg);
  }
}
