// Shared stdio/managed MCP connection lifecycle helpers (headless: no SDK imports).

import { errorMessage } from "./errors";
import { treeCloser, type ServerTransport } from "./process-tree";
import { stripTerminalControls } from "./terminal-text";

export const DEFAULT_STDIO_SHUTDOWN_GRACE_MS = 2_000;

/**
 * The logger to give an MCP SDK `Client`. Its default is the console, whose debug level writes to
 * stdout, which is the protocol stream under `karsa acp`. Debug lines are dropped; warnings go to
 * the caller.
 */
export function sdkLogger(onWarning?: (message: string) => void): { debug(): void; warn(...args: unknown[]): void } {
  return {
    debug: () => {},
    warn: (...args) => onWarning?.(stripTerminalControls(`MCP client: ${args.map(errorMessage).join(" ")}`)),
  };
}

export interface StdioStderrLike {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface StdioTransportLike extends ServerTransport {
  readonly stderr?: StdioStderrLike | null;
}

export interface ManagedMcpClient<TTransport> {
  connect(transport: TTransport, options?: { timeout?: number }): Promise<unknown>;
  close(): Promise<unknown>;
}

export interface StdioStderrTail {
  text(): string;
}

/** Captures the trailing `maxChars` of a child process's stderr stream into memory. */
export function attachStderrTail(stream: StdioStderrLike | null | undefined, maxChars: number): StdioStderrTail {
  let tail = "";
  stream?.on("data", (d: Buffer | string) => {
    tail = (tail + d.toString()).slice(-maxChars);
  });
  return {
    text: () => tail,
  };
}

export interface ManagedMcpOptions<TTransport, TClient extends ManagedMcpClient<TTransport>, TResult = undefined> {
  createTransport(): { transport: TTransport; child?: StdioTransportLike };
  createClient(): TClient;
  startTimeoutMs: number;
  shutdownGraceMs?: number;
  stderrTailChars: number;
  /** Runs after `connect` inside the same error/cleanup boundary (for example `listTools`). */
  afterConnect?(client: TClient): Promise<TResult>;
  /** Formats a connection/startup error with the trimmed stderr tail (empty when none). */
  formatError?(err: unknown, stderrTail: string): string;
}

export interface ManagedMcpResult<TClient, TResult> {
  client: TClient;
  /** Closes the client and terminates any remaining descendants of `child`. */
  close(): Promise<void>;
  /** Current captured stderr tail (untrimmed). */
  stderrTail(): string;
  value: TResult;
}

/**
 * Connects an MCP client over a caller-created transport, installs process-tree cleanup and
 * stderr tail capture, optionally runs `afterConnect`, and closes cleanly if startup fails.
 */
export async function openManagedMcpClient<TTransport, TClient extends ManagedMcpClient<TTransport>, TResult = undefined>(
  options: ManagedMcpOptions<TTransport, TClient, TResult>,
): Promise<ManagedMcpResult<TClient, TResult>> {
  const { transport, child } = options.createTransport();
  const stderr = attachStderrTail(child?.stderr, options.stderrTailChars);
  const client = options.createClient();
  const grace = options.shutdownGraceMs ?? DEFAULT_STDIO_SHUTDOWN_GRACE_MS;
  const close = treeCloser(child, () => client.close(), grace);
  const formatError =
    options.formatError ??
    ((err: unknown, tail: string) => {
      const msg = errorMessage(err);
      return tail ? `${msg}\n--- server stderr (last ${options.stderrTailChars} chars) ---\n${tail}` : msg;
    });

  try {
    await client.connect(transport, { timeout: options.startTimeoutMs });
    const value = options.afterConnect ? await options.afterConnect(client) : (undefined as TResult);
    return { client, close, stderrTail: stderr.text, value };
  } catch (err) {
    const tail = stderr.text().trim();
    await close();
    throw new Error(formatError(err, tail));
  }
}
