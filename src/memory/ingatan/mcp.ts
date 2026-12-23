import { openStdioMcp } from "../stdio-mcp";
import { buildChildEnv } from "./cli-runner";

const START_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;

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
  /** The transport is known to be gone. */
  lost?(): boolean;
}

export interface McpConnectOptions {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  /** The environment the child's is built from. Default: the process env. */
  baseEnv?: Record<string, string | undefined>;
  startTimeoutMs?: number;
  callTimeoutMs?: number;
}

/** Connects to `<command> serve` over stdio and lists the tools. Throws on failure. */
export async function connectMcp(options: McpConnectOptions): Promise<McpConnection> {
  const callTimeout = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const server = await openStdioMcp({
    command: options.command,
    args: options.args ?? ["serve"],
    cwd: options.cwd,
    env: buildChildEnv(options.env, options.baseEnv),
    startTimeoutMs: options.startTimeoutMs ?? START_TIMEOUT_MS,
  });
  const tools: McpToolInfo[] = server.tools.map((t) => {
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
      const res = await server.client.callTool({ name, arguments: args }, { timeout: callTimeout, signal });
      const content: unknown[] = Array.isArray(res.content) ? res.content : [];
      const texts: string[] = [];
      for (const part of content) {
        if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
          texts.push(String((part as { text?: unknown }).text ?? ""));
        }
      }
      return { texts, isError: res.isError === true };
    },
    close: server.close,
    lost: server.lost,
  };
}
