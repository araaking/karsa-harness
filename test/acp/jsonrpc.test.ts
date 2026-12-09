import { describe, expect, test } from "bun:test";
import { createConnection, ErrorCode, RpcError, type ConnectionOptions } from "../../src/acp";
import { lineQueue, tick, until } from "./helpers";

const LSEP = String.fromCharCode(0x2028);
const PSEP = String.fromCharCode(0x2029);

function setup(over: Partial<ConnectionOptions> = {}) {
  const q = lineQueue();
  const written: string[] = [];
  const diagnostics: string[] = [];
  const notifications: { method: string; params: unknown }[] = [];
  const conn = createConnection({
    lines: q.lines,
    write: (l) => void written.push(l),
    onRequest: async (method, params) => {
      if (method === "echo") return { echoed: params };
      throw new RpcError(ErrorCode.MethodNotFound, `Method not found: ${method}`);
    },
    onNotification: (method, params) => void notifications.push({ method, params }),
    onDiagnostic: (m) => diagnostics.push(m),
    ...over,
  });
  const run = conn.run();
  const out = () => written.map((l) => JSON.parse(l));
  return { q, conn, run, written, out, diagnostics, notifications };
}

describe("jsonrpc: framing and errors", () => {
  test("a request gets a result with the same id", async () => {
    const t = setup();
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "echo", params: { a: 1 } }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0]).toEqual({ jsonrpc: "2.0", id: 7, result: { echoed: { a: 1 } } });
    t.q.end();
    await t.run;
  });

  test("string ids are echoed unchanged", async () => {
    const t = setup();
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: "abc", method: "echo" }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0].id).toBe("abc");
    t.q.end();
  });

  test("invalid JSON is a parse error with a null id", async () => {
    const t = setup();
    t.q.push("{not json");
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    t.q.end();
  });

  test("invalid requests: not an object, no jsonrpc, a batch, a bad id", async () => {
    const t = setup();
    t.q.push("42");
    t.q.push(JSON.stringify({ id: 1, method: "echo" }));
    t.q.push(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "echo" }]));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: { a: 1 }, method: "echo" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: null, method: "echo" }));
    await until(() => t.written.length === 5, "five errors");
    const codes = t.out().map((m) => m.error?.code);
    expect(codes).toEqual([-32600, -32600, -32600, -32600, -32600]);
    // the one with a usable id echoes it
    expect(t.out()[1].id).toBe(1);
    t.q.end();
  });

  test("a message with neither method nor response shape is invalid", async () => {
    const t = setup();
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 3 }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0]).toMatchObject({ id: 3, error: { code: -32600 } });
    t.q.end();
  });

  test("blank lines are ignored", async () => {
    const t = setup();
    t.q.push("");
    t.q.push("   ");
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo" }));
    await until(() => t.written.length === 1, "response");
    expect(t.written).toHaveLength(1);
    t.q.end();
  });

  test("an unknown method is -32601 (from the handler)", async () => {
    const t = setup();
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "nope" }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0].error.code).toBe(-32601);
    t.q.end();
  });

  test("an RpcError keeps its code and data; any other error is -32603", async () => {
    const t = setup({
      onRequest: async (method) => {
        if (method === "a") throw new RpcError(-32002, "gone", { sessionId: "s" });
        throw new Error("boom");
      },
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "a" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "b" }));
    await until(() => t.written.length === 2, "responses");
    const byId = Object.fromEntries(t.out().map((m) => [m.id, m]));
    expect(byId[1].error).toEqual({ code: -32002, message: "gone", data: { sessionId: "s" } });
    expect(byId[2].error).toEqual({ code: -32603, message: "boom" });
    t.q.end();
  });

  test("a handler returning undefined answers {}", async () => {
    const t = setup({ onRequest: async () => undefined });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0].result).toEqual({});
    t.q.end();
  });

  test("notifications get no response and reach the handler; failures are diagnostics", async () => {
    const t = setup({
      onNotification: (method) => {
        if (method === "bad") throw new Error("handler broke");
      },
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", method: "bad" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", method: "whatever", params: {} }));
    await tick(30);
    expect(t.written).toEqual([]);
    expect(t.diagnostics.some((d) => d.includes("handler broke"))).toBe(true);
    t.q.end();
  });

  test("output is one line per message with no raw newline, U+2028 or U+2029", async () => {
    const t = setup();
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { text: "a\nb"+LSEP+"c"+PSEP+"d é 日本" } }));
    await until(() => t.written.length === 1, "response");
    const line = t.written[0]!;
    expect(line).not.toContain("\n");
    expect(line).not.toContain(LSEP);
    expect(line).not.toContain(PSEP);
    expect(JSON.parse(line).result.echoed.text).toBe("a\nb"+LSEP+"c"+PSEP+"d é 日本");
    t.q.end();
  });

  test("a result that cannot be serialised becomes an internal error response", async () => {
    const t = setup({ onRequest: async () => ({ big: 10n }) });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "x" }));
    await until(() => t.written.length === 1, "response");
    expect(t.out()[0]).toMatchObject({ id: 5, error: { code: -32603 } });
    t.q.end();
  });
});

describe("jsonrpc: concurrency", () => {
  test("a slow request does not block the next one", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({
      onRequest: async (method) => {
        if (method === "slow") await gate;
        return { method };
      },
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slow" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "fast" }));
    await until(() => t.written.length === 1, "fast response");
    expect(t.out()[0].id).toBe(2);
    release();
    await until(() => t.written.length === 2, "slow response");
    expect(t.out()[1].id).toBe(1);
    t.q.end();
  });

  test("the handler starts synchronously, before the next line is read", async () => {
    const order: string[] = [];
    const t = setup({
      onRequest: async (method) => {
        order.push(`start:${method}`);
        await tick(5);
        return {};
      },
      onNotification: (method) => void order.push(`note:${method}`),
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prompt" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", method: "cancel" }));
    await until(() => t.written.length === 1, "response");
    expect(order).toEqual(["start:prompt", "note:cancel"]);
    t.q.end();
  });

  test("$/cancel_request aborts the signal of that request only", async () => {
    const signals = new Map<string | number, AbortSignal>();
    const t = setup({
      onRequest: async (_m, _p, ctx) => {
        signals.set(ctx.id, ctx.signal);
        await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
        return { cancelled: true };
      },
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "a" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "b" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 1 } }));
    await until(() => t.written.length === 1, "first response");
    expect(t.out()[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { cancelled: true } });
    expect(signals.get(2)!.aborted).toBe(false);
    expect(t.notifications).toEqual([]); // not forwarded as an ordinary notification
    t.q.end();
    await t.run;
    expect(signals.get(2)!.aborted).toBe(true); // end of input aborts what is left
  });

  test("writes are serialised even when the sink is slow", async () => {
    let active = 0;
    let maxActive = 0;
    const written: string[] = [];
    const t = setup({
      write: async (line) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await tick(3);
        written.push(line);
        active--;
      },
    });
    for (let i = 1; i <= 5; i++) t.q.push(JSON.stringify({ jsonrpc: "2.0", id: i, method: "echo", params: i }));
    await until(() => written.length === 5, "five writes", 3000);
    expect(maxActive).toBe(1);
    t.q.end();
  });

  test("idle() resolves when in-flight requests are answered", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup({ onRequest: async () => (await gate, {}) });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x" }));
    await tick(5);
    let idle = false;
    void t.conn.idle().then(() => (idle = true));
    await tick(10);
    expect(idle).toBe(false);
    release();
    await until(() => idle, "idle");
    expect(t.written).toHaveLength(1);
    t.q.end();
  });
});

describe("jsonrpc: requests we send", () => {
  test("responses are matched by id, in any order", async () => {
    const t = setup();
    const a = t.conn.request("first", { n: 1 });
    const b = t.conn.request("second", { n: 2 });
    await until(() => t.written.length === 2, "two requests written");
    const [ra, rb] = t.out();
    expect(ra).toMatchObject({ jsonrpc: "2.0", method: "first", params: { n: 1 } });
    expect(rb).toMatchObject({ method: "second" });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: rb.id, result: "B" }));
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: ra.id, result: "A" }));
    expect(await a).toBe("A");
    expect(await b).toBe("B");
    t.q.end();
  });

  test("an error response rejects with an RpcError carrying code and data", async () => {
    const t = setup();
    const p = t.conn.request("x", {});
    await until(() => t.written.length === 1, "request");
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: t.out()[0].id, error: { code: -32000, message: "auth", data: { k: 1 } } }));
    const err = (await p.catch((e: any) => e)) as any;
    expect(err).toBeInstanceOf(RpcError);
    expect(err).toMatchObject({ code: -32000, message: "auth", data: { k: 1 } });
    t.q.end();
  });

  test("closing the input rejects every pending request", async () => {
    const t = setup();
    const p1 = t.conn.request("a", {});
    const p2 = t.conn.request("b", {});
    t.q.end();
    await t.run;
    for (const p of [p1, p2]) {
      const err = (await p.catch((e: any) => e)) as any;
      expect(err).toBeInstanceOf(RpcError);
      expect(err.code).toBe(ErrorCode.RequestCancelled);
    }
    // and a request after close fails at once
    expect(await t.conn.request("c", {}).catch((e: any) => e.code)).toBe(ErrorCode.RequestCancelled);
  });

  test("aborting the signal rejects, tells the peer with $/cancel_request, and forgets the id", async () => {
    const t = setup();
    const ac = new AbortController();
    const p = t.conn.request("slow", {}, { signal: ac.signal });
    await until(() => t.written.length === 1, "request");
    const id = t.out()[0].id;
    ac.abort();
    expect(((await p.catch((e: any) => e)) as any).code).toBe(ErrorCode.RequestCancelled);
    await until(() => t.written.length === 2, "cancel notice");
    expect(t.out()[1]).toEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } });
    // a late answer is ignored (and noted), not a crash
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    await tick(20);
    expect(t.diagnostics.some((d) => d.includes("unknown request"))).toBe(true);
    t.q.end();
  });

  test("an already aborted signal never sends the request", async () => {
    const t = setup();
    const ac = new AbortController();
    ac.abort();
    const err = (await t.conn.request("x", {}, { signal: ac.signal }).catch((e: any) => e)) as any;
    expect(err.code).toBe(ErrorCode.RequestCancelled);
    await tick(10);
    expect(t.written).toEqual([]);
    t.q.end();
  });

  test("notify() still writes after the input has ended", async () => {
    const t = setup();
    t.q.end();
    await t.run;
    await t.conn.notify("late", { a: 1 });
    expect(t.out().at(-1)).toMatchObject({ method: "late" });
  });

  test("a failing write sink is a diagnostic, not a crash", async () => {
    const t = setup({
      write: () => {
        throw new Error("EPIPE");
      },
    });
    t.q.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo" }));
    await until(() => t.diagnostics.length > 0, "diagnostic");
    expect(t.diagnostics[0]).toContain("EPIPE");
    t.q.end();
  });
});
