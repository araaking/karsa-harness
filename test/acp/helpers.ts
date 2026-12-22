import { PassThrough } from "node:stream";
import type { OutStream } from "../../src/cli/deps";

/** An async line source the test pushes into. */
export function lineQueue(): { lines: AsyncIterable<string>; push(line: string): void; end(): void } {
  const buffered: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  async function* gen(): AsyncGenerator<string> {
    for (;;) {
      if (buffered.length > 0) {
        yield buffered.shift()!;
        continue;
      }
      if (ended) return;
      await new Promise<void>((r) => (wake = r));
    }
  }
  return {
    lines: gen(),
    push(line) {
      buffered.push(line);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
  };
}

export const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await tick(3);
  }
}

export interface Msg {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

/**
 * A scripted ACP client for tests. `stdin` is what the agent reads; `stdout` is what it writes
 * (every line must be valid JSON-RPC; bad lines are collected in `badLines`).
 * Requests the agent sends to the client are answered by `handlers`.
 */
export class AcpPeer {
  readonly stdin = new PassThrough();
  readonly messages: Msg[] = [];
  readonly badLines: string[] = [];
  readonly handlers: Record<string, (params: any) => unknown | Promise<unknown>> = {};
  /** Requests received from the agent, in order. */
  readonly incoming: Msg[] = [];
  /** Method of every request sent with `request`, by id (to check its result against the schema). */
  readonly sent = new Map<number | string, string>();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (m: Msg) => void>();

  readonly stdout: OutStream = {
    write: (chunk: string) => {
      this.feed(chunk);
      return true;
    },
  };

  private feed(chunk: string): void {
    this.buffer += chunk;
    let i = this.buffer.indexOf("\n");
    while (i >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      this.onLine(line);
      i = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let msg: Msg;
    try {
      msg = JSON.parse(line) as Msg;
      if (msg.jsonrpc !== "2.0" || typeof msg !== "object" || msg === null) throw new Error("not json-rpc");
    } catch {
      this.badLines.push(line);
      return;
    }
    this.messages.push(msg);
    if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
      this.incoming.push(msg);
      void this.answer(msg);
    } else if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      this.waiting.get(msg.id)?.(msg);
      this.waiting.delete(msg.id);
    }
  }

  private async answer(msg: Msg): Promise<void> {
    const handler = this.handlers[msg.method!];
    if (!handler) {
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no handler" } });
      return;
    }
    try {
      const result = await handler(msg.params);
      this.write({ jsonrpc: "2.0", id: msg.id, result });
    } catch (e) {
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e) } });
    }
  }

  /** Raw line to the agent. */
  writeLine(line: string): void {
    this.stdin.write(`${line}\n`);
  }

  write(obj: unknown): void {
    this.writeLine(JSON.stringify(obj));
  }

  /** Sends a request; resolves with the whole response message. */
  request(method: string, params?: unknown): Promise<Msg> {
    const id = this.nextId++;
    this.sent.set(id, method);
    const p = new Promise<Msg>((resolve) => this.waiting.set(id, resolve));
    this.write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return p;
  }

  /** Sends a request and returns its result; throws on an error response. */
  async call(method: string, params?: unknown): Promise<any> {
    const res = await this.request(method, params);
    if (res.error) throw new Error(`${method}: ${res.error.code} ${res.error.message}`);
    return res.result;
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  /** The `update` objects of every `session/update` so far (optionally of one session). */
  updates(sessionId?: string): any[] {
    return this.messages
      .filter((m) => m.method === "session/update" && (sessionId === undefined || m.params?.sessionId === sessionId))
      .map((m) => m.params.update);
  }

  end(): void {
    this.stdin.end();
  }
}

/** Compact "kind:detail" lines of the updates, for readable order assertions. */
export function summarize(updates: any[]): string[] {
  return updates.map((u) => {
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
      case "user_message_chunk":
        return `${u.sessionUpdate}:${u.content?.text}`;
      case "tool_call":
        return `tool_call:${u.toolCallId}:${u.status}`;
      case "tool_call_update":
        return `tool_call_update:${u.toolCallId}:${u.status ?? "-"}`;
      default:
        return u.sessionUpdate;
    }
  });
}
