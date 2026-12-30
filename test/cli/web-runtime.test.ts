import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import type { Timers } from "../../src/cli/timers";
import * as core from "../../src/core";
import { createWebServer, type CreateWebServerOptions, type WebServer } from "../../src/cli/frontends/web/web";
import { createSseHub, MAX_BACKLOG_BYTES } from "../../src/cli/frontends/web/web-hub";
import { DEFAULT_USAGE, textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { fakeMemory, makeHarness, makeSandbox, waitFor, writeTestConfig, type FakeMemory, type Sandbox } from "./helpers";

let sb: Sandbox;
let server: WebServer | undefined;
let base = "";
let memory: FakeMemory;

beforeEach(async () => {
  sb = await makeSandbox();
  memory = fakeMemory();
  await writeTestConfig(sb, { memory: memory.provider.name });
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await sb.cleanup();
});

function manualTimers() {
  const pending = new Set<{ ms: number; fn: () => void }>();
  const timers: Timers = {
    after(ms, fn) {
      const t = { ms, fn };
      pending.add(t);
      return () => void pending.delete(t);
    },
    every: () => () => {},
  };
  return {
    timers,
    armed: (ms: number) => [...pending].filter((t) => t.ms === ms).length,
    fire(ms: number) {
      for (const t of [...pending].filter((t) => t.ms === ms)) {
        pending.delete(t);
        t.fn();
      }
    },
  };
}

async function start(turns: Turn[], extra: Partial<CreateWebServerOptions> = {}): Promise<void> {
  const h = makeHarness(sb, { turns, memory });
  server = createWebServer({ deps: h.deps, loaded: await loadCliConfig(h.deps), port: 0, ...extra });
  base = `http://127.0.0.1:${(await server.listen()).port}`;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-karsa-token": server!.token },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

const create = async (): Promise<string> => (await call("POST", "/api/sessions", { cwd: sb.cwd })).data.sessionId;
const statusOf = async (id: string) => (await call("GET", `/api/sessions/${id}`)).status;

/** Collects what an event stream delivers until it is aborted. */
async function subscribe(id: string) {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/sessions/${id}/events?token=${server!.token}`, { signal: abort.signal });
  const got = { text: "", stop: () => abort.abort() };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) got.text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  return got;
}

const askTurn = (args: Record<string, unknown>) => toolCallTurn([{ id: "a1", name: "ask_user", args }]);

describe("F3: ask_user", () => {
  test("the question reaches the browser and its answer reaches the model", async () => {
    await start([askTurn({ question: "Which?", options: [{ id: "a", label: "A" }], allowFreeText: false }), textReply("ok")]);
    const id = await create();
    const events = await subscribe(id);
    const prompt = call("POST", `/api/sessions/${id}/prompt`, { text: "go" });
    await waitFor(() => events.text.includes("event: ask_user"), "the question");
    const qid = JSON.parse(/event: ask_user\ndata: (.*)\n/.exec(events.text)![1]!).id as string;
    const answer = (body: object) => call("POST", `/api/sessions/${id}/ask_user`, { id: qid, ...body });
    expect((await answer({ optionId: "zzz" })).status).toBe(400);
    expect((await answer({ text: "free" })).status).toBe(400);
    expect((await answer({ optionId: "a" })).status).toBe(200);
    expect((await prompt).data.stopReason).toBe("end_turn");
    await waitFor(() => events.text.includes("event: resolved"), "the resolved event");
    events.stop();
  });

  test("with nobody connected it is cancelled after the timeout", async () => {
    const clock = manualTimers();
    await start([askTurn({ question: "Anyone?" }), textReply("ok")], { timers: clock.timers, askTimeoutMs: 1234 });
    const id = await create();
    const prompt = call("POST", `/api/sessions/${id}/prompt`, { text: "go" });
    await waitFor(() => clock.armed(1234) === 1, "the timer");
    clock.fire(1234);
    expect((await prompt).data.stopReason).toBe("end_turn");
  });
});

describe("F4: the event stream", () => {
  test("a 20 KB answer in 4000 deltas is well under 1 MB and carries no message snapshot per delta", async () => {
    const turn: Turn = async function* () {
      for (let i = 0; i < 4000; i++) yield { type: "text_delta" as const, text: "word " };
      yield {
        type: "done" as const,
        message: { role: "assistant" as const, content: [{ type: "text" as const, text: "word ".repeat(4000) }] },
        usage: DEFAULT_USAGE,
        stopReason: "end_turn" as const,
      };
    };
    await start([turn]);
    const id = await create();
    const events = await subscribe(id);
    await call("POST", `/api/sessions/${id}/prompt`, { text: "go" });
    await waitFor(() => events.text.includes('"type":"agent_end"'), "the end");
    expect(events.text.length).toBeLessThan(1_000_000);
    expect(events.text).toContain('{"type":"message_update","delta":{"type":"text_delta","text":"word "}}');
    events.stop();
  });

  function slowResponse() {
    const written: string[] = [];
    let accept = true;
    let drain: (() => void) | undefined;
    const res = {
      writableLength: 0,
      destroyed: false,
      write(chunk: string) {
        written.push(chunk);
        return accept;
      },
      once: (_e: string, fn: () => void) => void (drain = fn),
      destroy: () => void (res.destroyed = true),
      end: () => {},
    };
    return {
      res,
      written,
      as: res as unknown as ServerResponse,
      block: () => void (accept = false),
      drain() {
        accept = true;
        drain!();
      },
    };
  }

  test("text deltas are merged while a subscriber is slow, in order with other events", () => {
    const hub = createSseHub(() => {});
    const slow = slowResponse();
    hub.add(slow.as, []);
    slow.block();
    hub.sendDelta({ type: "text_delta", text: "a" }); // the write that reports the full buffer
    hub.sendDelta({ type: "text_delta", text: "b" });
    hub.sendDelta({ type: "text_delta", text: "c" });
    hub.send("notice", "n");
    hub.sendDelta({ type: "text_delta", text: "d" });
    expect(slow.written).toHaveLength(2);
    slow.drain();
    expect(slow.written.slice(2).map((f) => f.split("data: ")[1]!.trim())).toEqual([
      '{"type":"message_update","delta":{"type":"text_delta","text":"bc"}}',
      '"n"',
      '{"type":"message_update","delta":{"type":"text_delta","text":"d"}}',
    ]);
  });

  test("a subscriber whose backlog passes the limit is dropped", () => {
    const hub = createSseHub(() => {});
    const slow = slowResponse();
    hub.add(slow.as, []);
    slow.block();
    hub.sendDelta({ type: "text_delta", text: "a" });
    hub.sendDelta({ type: "text_delta", text: "x".repeat(MAX_BACKLOG_BYTES) });
    expect(slow.res.destroyed).toBe(false);
    hub.sendDelta({ type: "text_delta", text: "y" });
    expect(slow.res.destroyed).toBe(true);
    expect(hub.size).toBe(0);
  });

  test("nothing is serialised without a subscriber", () => {
    const hub = createSseHub(() => {});
    let serialised = 0;
    hub.send("agent", { toJSON: () => ++serialised });
    expect(serialised).toBe(0);
  });
});

describe("F5: live sessions", () => {
  const stored = async (): Promise<string> => {
    const id = await create();
    await call("POST", `/api/sessions/${id}/prompt`, { text: "hello" });
    await call("DELETE", `/api/sessions/${id}`);
    return id;
  };

  test("a resume reads the whole log once", async () => {
    await start([textReply("one"), textReply("two")]);
    const id = await stored();
    const parsers = spyOn(core, "createSessionLogParser");
    try {
      expect((await call("POST", "/api/sessions", { resumeId: id })).data.sessionId).toBe(id);
      // One for the header line, one for the log.
      expect(parsers).toHaveBeenCalledTimes(2);
    } finally {
      parsers.mockRestore();
    }
    // What the first run wrote is there: the model is sent it again.
    await call("POST", `/api/sessions/${id}/prompt`, { text: "more" });
    expect((await call("GET", `/api/sessions/${id}/history`)).data.items.map((i: { text?: string }) => i.text)).toEqual(["hello", "one", "more", "two"]);
  });

  test("two resumes of one session at once start it once", async () => {
    await start([textReply("one")]);
    const id = await stored();
    const before = memory.calls.start.length;
    const [a, b] = await Promise.all([1, 2].map(() => call("POST", "/api/sessions", { resumeId: id })));
    expect([a!.data.sessionId, b!.data.sessionId]).toEqual([id, id]);
    expect(memory.calls.start.length - before).toBe(1);
    await server!.close();
    expect(memory.calls.stops).toBe(memory.calls.start.length);
  });

  test("a session nobody is connected to is closed when idle; a connected one is not", async () => {
    const clock = manualTimers();
    await start([], { timers: clock.timers, idleTimeoutMs: 999 });
    const [watched, unused] = [await create(), await create()];
    const events = await subscribe(watched);
    await waitFor(() => clock.armed(999) === 1, "one idle timer");
    clock.fire(999);
    await waitFor(() => memory.calls.stops === 1, "the idle session stopped");
    expect(await statusOf(unused)).toBe(404);
    expect(await statusOf(watched)).toBe(200);
    events.stop();
    await waitFor(() => clock.armed(999) === 1, "the timer armed after the browser left");
  });

  test("at the cap the least recently used idle session makes room", async () => {
    await start([], { maxSessions: 2 });
    const [a, b] = [await create(), await create()];
    await statusOf(a); // `b` is now the least recently used
    const c = await create();
    expect(await statusOf(a)).toBe(200);
    expect(await statusOf(b)).toBe(404);
    expect(await statusOf(c)).toBe(200);
  });

  test("429 when every session is busy", async () => {
    await start([askTurn({ question: "?" }), textReply("ok")], { maxSessions: 1 });
    const id = await create();
    const events = await subscribe(id);
    const prompt = call("POST", `/api/sessions/${id}/prompt`, { text: "go" });
    await waitFor(() => events.text.includes("event: ask_user"), "busy");
    expect((await call("POST", "/api/sessions", { cwd: sb.cwd })).status).toBe(429);
    await server!.close();
    await prompt.catch(() => {});
    expect(memory.calls.stops).toBe(memory.calls.start.length);
    events.stop();
  });

  test("closing the server stops a session that is still starting", async () => {
    await start([]);
    const opening = create().catch(() => "");
    await waitFor(() => memory.calls.start.length === 1, "the start");
    await server!.close();
    await opening;
    expect(memory.calls.stops).toBe(1);
  });
});
