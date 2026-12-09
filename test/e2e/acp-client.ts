// A scripted ACP client for the end-to-end tests: talks to a real `karsa acp` subprocess
// (started through test/e2e/karsa-process.ts) and checks that stdout carries protocol and nothing else.

import type { KarsaProcess } from "./karsa-process";

export interface WireMsg {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

export class AcpProcClient {
  readonly messages: WireMsg[] = [];
  /** stdout lines that are not valid JSON-RPC (must stay empty). */
  readonly badLines: string[] = [];
  readonly handlers: Record<string, (params: any) => unknown> = {};
  private seen = 0;
  private nextId = 1;
  private readonly waiting = new Map<number | string, (m: WireMsg) => void>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(readonly proc: KarsaProcess) {
    this.timer = setInterval(() => this.poll(), 10);
  }

  private poll(): void {
    while (this.seen < this.proc.stdoutLines.length) {
      const line = this.proc.stdoutLines[this.seen++]!;
      let msg: WireMsg;
      try {
        msg = JSON.parse(line) as WireMsg;
        if (msg === null || typeof msg !== "object" || msg.jsonrpc !== "2.0") throw new Error("not json-rpc");
        const isRequest = typeof msg.method === "string";
        const isResponse = !isRequest && msg.id !== undefined && ("result" in msg || "error" in msg);
        if (!isRequest && !isResponse) throw new Error("neither request, notification nor response");
      } catch {
        this.badLines.push(line);
        continue;
      }
      this.messages.push(msg);
      if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) void this.answer(msg);
      else if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
        this.waiting.get(msg.id)?.(msg);
        this.waiting.delete(msg.id);
      }
    }
  }

  private async answer(msg: WireMsg): Promise<void> {
    const handler = this.handlers[msg.method!];
    if (!handler) {
      this.proc.sendLine(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no handler" } }));
      return;
    }
    const result = await handler(msg.params);
    this.proc.sendLine(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  }

  request(method: string, params?: unknown): Promise<WireMsg> {
    const id = this.nextId++;
    const p = new Promise<WireMsg>((resolve) => this.waiting.set(id, resolve));
    this.proc.sendLine(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }));
    return p;
  }

  async call(method: string, params?: unknown): Promise<any> {
    const res = await this.request(method, params);
    if (res.error) throw new Error(`${method}: ${res.error.code} ${res.error.message}`);
    return res.result;
  }

  notify(method: string, params?: unknown): void {
    this.proc.sendLine(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }));
  }

  updates(sessionId?: string): any[] {
    return this.messages
      .filter((m) => m.method === "session/update" && (sessionId === undefined || m.params?.sessionId === sessionId))
      .map((m) => m.params.update);
  }

  close(): void {
    clearInterval(this.timer);
    this.poll();
  }
}
