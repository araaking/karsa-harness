// `POST /api/sessions/:id/prompt` with `wait: false`: the request is answered at once, and the session's
// stream gets exactly one `turn_result` for the turn, however it ends. Also what a permission question
// of the web UI says an "always allow" answer covers.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { createSseHub } from "../../src/cli/frontends/web/web-hub";
import type { Timers } from "../../src/cli/timers";
import { Agent } from "../../src/core";
import { textReply, toolCallTurn, waitUntilAborted, type Turn } from "../support/fake-llm";
import { fakeMemory, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

const CANCELLED = { stopReason: "cancelled", explanation: "Cancelled before the model finished." };

let sb: Sandbox;
let web: Web | undefined;
let streams: Stream[];
let unhandled: unknown[];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  streams = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
  for (const s of streams) s.stop();
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

async function start(turns: Turn[], options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, turns, options);
  return web;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${web!.base}${path}`, {
    method,
    headers: webHeaders(web!.server.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

const create = async (): Promise<string> => (await call("POST", "/api/sessions", { cwd: sb.cwd })).data.sessionId;
const send = (id: string, text = "go", more: Record<string, unknown> = { wait: false }) =>
  call("POST", `/api/sessions/${id}/prompt`, { text, ...more });
const view = async (id: string) => (await call("GET", `/api/sessions/${id}`)).data;

/** A model turn that waits for `release`, then plays `reply`. */
function held(reply: ReturnType<typeof textReply> = textReply("done")): { turn: Turn; release(): void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return {
    turn: async function* () {
      await gate;
      yield* reply;
    },
    release,
  };
}

interface Stream {
  /** `[event, data]` of every complete frame so far (comment lines left out). */
  frames(): [string, any][];
  /** The data of every frame of one event. */
  of(event: string): any[];
  /** The server ended the stream. */
  ended: boolean;
  stop(): void;
}

async function subscribe(path: string): Promise<Stream> {
  const abort = new AbortController();
  const res = await fetch(`${web!.base}${path}`, { headers: { "x-karsa-token": web!.server.token }, signal: abort.signal });
  let text = "";
  const frames = (): [string, any][] =>
    text
      .split("\n\n")
      .slice(0, -1)
      .flatMap((frame): [string, any][] => {
        const m = /^event: (.*)\ndata: (.*)$/.exec(frame);
        return m ? [[m[1]!, JSON.parse(m[2]!)]] : [];
      });
  const stream: Stream = {
    frames,
    of: (name) => frames().flatMap(([event, data]) => (event === name ? [data] : [])),
    ended: false,
    stop: () => abort.abort(),
  };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) text += decoder.decode(chunk, { stream: true });
    stream.ended = true;
  })().catch(() => {});
  streams.push(stream);
  return stream;
}

const follow = (id: string) => subscribe(`/api/sessions/${id}/events`);

describe("prompt with wait: false", () => {
  test("is answered before the model finishes, and the session stays working until one turn_result", async () => {
    const model = held();
    await start([model.turn]);
    const id = await create();
    const stream = await follow(id);
    const all = await subscribe("/api/events");

    expect(await send(id)).toEqual({ status: 202, data: { mode: "started" } });
    // Said at once: the session is busy from before the answer.
    expect(await view(id)).toMatchObject({ state: "working", busy: true });
    expect(stream.of("turn_result")).toEqual([]);

    model.release();
    await waitFor(() => all.of("session").at(-1)?.state === "idle", "the end of the turn");
    await waitFor(() => stream.of("turn_result").length === 1, "the result");
    expect(stream.of("turn_result")).toEqual([{ stopReason: "end_turn" }]);
    expect(stream.of("agent").at(-1)).toMatchObject({ type: "agent_end", stopReason: "end_turn" });
    expect(await view(id)).toMatchObject({ state: "idle", busy: false });
    expect(all.of("session").map((s) => s.state)).toEqual(["idle", "working", "idle"]);
  });

  test("the next prompt after turn_result starts a turn of its own", async () => {
    await start([textReply("one"), textReply("two")]);
    const id = await create();
    const stream = await follow(id);

    expect((await send(id, "first")).data).toEqual({ mode: "started" });
    await waitFor(() => stream.of("turn_result").length === 1, "the first result");
    expect(await send(id, "second")).toEqual({ status: 202, data: { mode: "started" } });
    await waitFor(() => stream.of("turn_result").length === 2, "the second result");
    expect(web!.h.llm.calls).toBe(2);
  });

  test("while it runs, more text steers and commands answer as ever; no second turn_result", async () => {
    const model = held();
    await start([model.turn, textReply("steered")]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => web!.h.llm.calls === 1, "the model call");

    expect(await send(id, "plain words")).toEqual({ status: 202, data: { mode: "steer" } });
    expect(await send(id, "/compact")).toMatchObject({
      status: 200,
      data: { handled: true, output: expect.stringContaining("/compact is available after the current turn") },
    });
    expect(await send(id, "/nope")).toMatchObject({ status: 200, data: { output: expect.stringContaining("Unknown command /nope") } });

    model.release();
    await waitFor(() => stream.of("turn_result").length > 0, "the result");
    expect((await view(id)).state).toBe("idle");
    expect(JSON.stringify(web!.h.llm.requests[1]!.messages)).toContain("plain words");
    expect(stream.of("turn_result")).toEqual([{ stopReason: "end_turn" }]);
  });

  test("a failed model call is a turn_result with the sentence a waiting request gets", async () => {
    const failing = (): Turn => () => {
      throw new Error("model is down");
    };
    await start([failing(), failing()]);
    const id = await create();
    const waited = (await send(id, "go", {})).data;
    expect(waited).toMatchObject({ stopReason: "error", explanation: expect.stringContaining("model is down") });

    const stream = await follow(id);
    expect((await send(id)).status).toBe(202);
    await waitFor(() => stream.of("turn_result").length > 0, "the result");
    expect(stream.of("turn_result")).toEqual([waited]);
    expect(await view(id)).toMatchObject({ state: "idle", busy: false });
    expect(stream.of("turn_result")).toHaveLength(1);
  });

  test("a failure while the result is being sent still frees the session, and the engine stays up", async () => {
    await start([textReply("fine again")]);
    const id = await create();
    const unreadable = {
      get stopReason(): never {
        throw new Error("the result broke");
      },
    };
    const prompt = spyOn(Agent.prototype, "prompt").mockImplementation(async () => unreadable);
    try {
      expect((await send(id)).status).toBe(202);
      await waitFor(() => web!.h.err.text().includes("warning: the result broke"), "the warning");
    } finally {
      prompt.mockRestore();
    }
    expect(await view(id)).toMatchObject({ state: "idle", busy: false });
    expect((await send(id, "again", {})).data.stopReason).toBe("end_turn");
  });

  test.each([
    ["rejects", () => Promise.reject(new Error("the host broke"))],
    ["throws", (): never => { throw new Error("the host broke"); }],
  ])("a prompt that %s inside the host is a turn_result too, not an unhandled rejection", async (_how, broken) => {
    await start([textReply("fine again")]);
    const id = await create();
    const stream = await follow(id);
    const prompt = spyOn(Agent.prototype, "prompt").mockImplementation(broken);
    try {
      expect((await send(id)).status).toBe(202);
      await waitFor(() => stream.of("turn_result").length > 0, "the result");

      expect(stream.of("turn_result")).toEqual([{ stopReason: "error", explanation: "The request failed: the host broke" }]);
      expect(await view(id)).toMatchObject({ state: "idle", busy: false });
      expect(web!.h.err.text()).toContain("warning: the host broke");
      // The same throw, waited for, is the 500 it was.
      expect(await send(id, "again", {})).toEqual({ status: 500, data: { error: "the host broke" } });
    } finally {
      prompt.mockRestore();
    }
    // And the session still works.
    await send(id, "once more");
    await waitFor(() => stream.of("turn_result").length === 2, "the next result");
    expect(stream.of("turn_result")[1]).toEqual({ stopReason: "end_turn" });
  });

  test("cancel ends it with one cancelled turn_result", async () => {
    await start([waitUntilAborted()]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => web!.h.llm.calls === 1, "the model call");

    expect((await call("POST", `/api/sessions/${id}/cancel`, {})).status).toBe(200);
    await waitFor(() => stream.of("turn_result").length > 0, "the result");

    expect(await view(id)).toMatchObject({ state: "idle", busy: false });
    expect(stream.of("turn_result")).toEqual([CANCELLED]);
  });

  test("cancel right after the answer still stops the turn", async () => {
    await start([waitUntilAborted()]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await call("POST", `/api/sessions/${id}/cancel`, {});
    await waitFor(() => stream.of("turn_result").length > 0, "the result");
    expect(stream.of("turn_result")).toEqual([CANCELLED]);
  });

  test("deleting the session tells its stream the result before it closes it", async () => {
    await start([waitUntilAborted()]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => web!.h.llm.calls === 1, "the model call");

    expect((await call("DELETE", `/api/sessions/${id}`)).status).toBe(200);
    await waitFor(() => stream.ended, "the end of the stream");

    expect(stream.of("turn_result")).toEqual([CANCELLED]);
    expect(stream.frames().slice(-2).map(([event]) => event)).toEqual(["turn_result", "closed"]);
  });

  test("closing the server does the same", async () => {
    await start([waitUntilAborted()]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => web!.h.llm.calls === 1, "the model call");

    await web!.server.close();
    web = undefined;
    await waitFor(() => stream.ended, "the end of the stream");

    expect(stream.of("turn_result")).toEqual([CANCELLED]);
    expect(stream.frames().slice(-2).map(([event]) => event)).toEqual(["turn_result", "closed"]);
  });

  test("a turn that had already ended is not called cancelled when its session is closed just then", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const memory = fakeMemory();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let capturing = false;
    const startMemory = memory.provider.start.bind(memory.provider);
    // Holds the turn after its `agent_end`, where memory keeps what was said.
    memory.provider.start = async (ctx) => {
      const session = await startMemory(ctx);
      session.onTurnEnd = async () => {
        capturing = true;
        await gate;
      };
      return session;
    };
    await start([textReply("hello")], { memory });
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => capturing, "the capture");

    const closed = call("DELETE", `/api/sessions/${id}`);
    await waitFor(() => stream.ended, "the end of the stream");
    release();
    await closed;

    expect(stream.of("turn_result")).toEqual([{ stopReason: "end_turn" }]);
  });

  test("the idle close cannot retire the session in the middle of its turn", async () => {
    let now = 0;
    const pending = new Set<{ at: number; ms: number; fn: () => void }>();
    const timers: Timers = {
      after(ms, fn) {
        const t = { at: now + ms, ms, fn };
        pending.add(t);
        return () => void pending.delete(t);
      },
      every: () => () => {},
    };
    const armed = () => [...pending].filter((t) => t.ms === 999).length;
    const model = held();
    await start([model.turn], { timers, idleTimeoutMs: 999 });
    const id = await create();
    expect(armed()).toBe(1);

    await send(id);
    expect(armed()).toBe(0);
    now += 10_000;
    for (const t of [...pending]) if (t.ms === 999) t.fn();
    expect((await view(id)).state).toBe("working");

    model.release();
    await waitFor(() => armed() === 1, "the idle timer after the turn");
  });

  test("a command that answers by itself is answered as ever, with no turn_result", async () => {
    await start([textReply("later")]);
    const id = await create();
    const stream = await follow(id);

    expect(await send(id, "/plan status")).toEqual({ status: 200, data: { handled: true, output: "Plan mode is off." } });
    expect((await view(id)).state).toBe("idle");

    await send(id, "go");
    await waitFor(() => stream.of("turn_result").length > 0, "the result");
    expect(stream.of("turn_result")).toEqual([{ stopReason: "end_turn" }]);
  });

  test("a command that expands to a prompt, and an unknown one, start a turn", async () => {
    await mkdir(join(sb.home, "commands"), { recursive: true });
    await Bun.write(join(sb.home, "commands", "greet.md"), "Say hello to $ARGUMENTS\n");
    await start([textReply("hello"), textReply("eh")]);
    const id = await create();
    const stream = await follow(id);

    expect(await send(id, "/greet Sari")).toEqual({ status: 202, data: { mode: "started" } });
    await waitFor(() => stream.of("turn_result").length === 1, "the first result");
    expect(JSON.stringify(web!.h.llm.requests[0]!.messages)).toContain("Say hello to Sari");

    expect(await send(id, "/nope")).toEqual({ status: 202, data: { mode: "started" } });
    await waitFor(() => stream.of("turn_result").length === 2, "the second result");
    expect(JSON.stringify(web!.h.llm.requests[1]!.messages)).toContain("/nope");
  });

  test("a refused request is refused as ever: no text, and an unknown session", async () => {
    await start([]);
    const id = await create();
    expect((await send(id, "  ")).status).toBe(400);
    expect((await send("nope")).status).toBe(404);
    expect(await view(id)).toMatchObject({ state: "idle", busy: false });
  });

  test("without wait: false the request waits, and the stream gets no turn_result", async () => {
    await start([textReply("one"), textReply("two")]);
    const id = await create();
    const stream = await follow(id);

    expect(await send(id, "first", {})).toEqual({ status: 200, data: { stopReason: "end_turn" } });
    expect(await send(id, "second", { wait: true })).toEqual({ status: 200, data: { stopReason: "end_turn" } });
    await waitFor(() => stream.of("agent").filter((e) => e.type === "agent_end").length === 2, "both turns");

    expect(stream.of("turn_result")).toEqual([]);
  });
});

describe("the session stream and a slow reader", () => {
  test("what was held back for it still goes out when the stream is closed", () => {
    const written: string[] = [];
    let ended = false;
    // A socket that is always full.
    const res = {
      write: (chunk: string) => (written.push(chunk), false),
      once: () => {},
      end: () => void (ended = true),
    } as unknown as ServerResponse;
    const hub = createSseHub(() => {});
    hub.add(res, []);

    hub.send("turn_result", { stopReason: "cancelled" });
    hub.send("closed", {});
    hub.closeAll();

    expect(written.join("")).toEndWith('event: turn_result\ndata: {"stopReason":"cancelled"}\n\nevent: closed\ndata: {}\n\n');
    expect(ended).toBe(true);
    expect(hub.size).toBe(0);
  });
});

describe("a permission question of the web UI", () => {
  test("says what an always-allow answer covers, next to its English name", async () => {
    await start([toolCallTurn([{ id: "b1", name: "bash", args: { command: "npm test" } }]), textReply("done")]);
    const id = await create();
    const stream = await follow(id);
    await send(id);
    await waitFor(() => stream.of("permission").length === 1, "the question");

    const [question] = stream.of("permission");
    expect(question.options).toEqual([
      { id: "allow_once", name: "Allow once", kind: "allow_once" },
      {
        id: "allow_always",
        name: "Always allow `npm test` commands in this project",
        kind: "allow_always",
        scope: { kind: "bash_prefix", value: "npm test" },
      },
      { id: "allow_session", name: "Allow all bash commands for this session", kind: "allow_always" },
      { id: "reject_once", name: "Reject", kind: "reject_once" },
    ]);
    await call("POST", `/api/sessions/${id}/permission`, { id: question.id, optionId: "reject_once" });
    await waitFor(() => stream.of("turn_result").length === 1, "the result");
  });
});
