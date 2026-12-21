import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { buildChildEnv } from "./cli-runner";
import { terminateTree } from "./proc";

export const START_TIMEOUT_MS = 30_000;
export const CALL_TIMEOUT_MS = 60_000;
export const SHUTDOWN_GRACE_MS = 2_000;
export const STDERR_TAIL_CHARS = 2_000;

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpCallResult {
  /** Text parts of the MCP content, in order. */
  texts: string[];
  isError: boolean;
}

export interface McpConnection {
  tools: McpToolInfo[];
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  /** Closes the client (ends the child's stdin), then kills the process after a short grace period. */
  close(): Promise<void>;
}

export interface McpConnectOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
}

/** Connects to `<command> serve` over stdio and lists the tools. Throws on failure. */
export async function connectMcp(options: McpConnectOptions): Promise<McpConnection> {
  const startTimeout = options.startTimeoutMs ?? START_TIMEOUT_MS;
  const callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args ?? ["serve"],
    cwd: options.cwd,
    env: buildChildEnv(options.env),
    stderr: "pipe",
  });
  let stderrTail = "";
  transport.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = (stderrTail + d.toString()).slice(-STDERR_TAIL_CHARS);
  });
  const client = new Client({ name: "karsa", version: "0.1.0" });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const pid = transport.pid;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killer = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          // SIGTERM, then SIGKILL after a grace period (the whole tree on Windows).
          if (pid) void terminateTree(pid, SHUTDOWN_GRACE_MS).then(resolve, resolve);
          else resolve();
        }, SHUTDOWN_GRACE_MS);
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
    const tools: McpToolInfo[] = listed.tools.map((t) => {
      const ann = t.annotations as { readOnlyHint?: unknown; destructiveHint?: unknown } | undefined;
      const annotations =
        ann && (typeof ann.readOnlyHint === "boolean" || typeof ann.destructiveHint === "boolean")
          ? {
              ...(typeof ann.readOnlyHint === "boolean" ? { readOnlyHint: ann.readOnlyHint } : {}),
              ...(typeof ann.destructiveHint === "boolean" ? { destructiveHint: ann.destructiveHint } : {}),
            }
          : undefined;
      return {
        name: t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
        ...(annotations ? { annotations } : {}),
      };
    });
    return {
      tools,
      async callTool(name, args, signal) {
        const res = await client.callTool({ name, arguments: args }, { timeout: callTimeout, signal });
        const content: unknown[] = Array.isArray(res.content) ? res.content : [];
        const texts: string[] = [];
        for (const part of content) {
          if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
            texts.push(String((part as { text?: unknown }).text ?? ""));
          }
        }
        return { texts, isError: res.isError === true };
      },
      close,
    };
  } catch (e) {
    const tail = stderrTail.trim();
    await close();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(tail ? `${msg}
--- server stderr (last ${STDERR_TAIL_CHARS} chars) ---
${tail}` : msg);
  }
}
