// `GET /api/events`: the state of every live session in one stream, and what follows from someone
// watching it (a question in a session nobody has open is not cancelled). Also `state` and paging
// in `GET /api/sessions`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_ASK_TIMEOUT_MS } from "../../src/cli/frontends/web/web";
import type { Timers } from "../../src/cli/timers";
import { sessionDir, sessionLogPath } from "../../src/config";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { fakeMemory, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

const SIX_MINUTES = 6 * 60_000;

let sb: Sandbox;
let web: Web | undefined;
let streams: Stream[];

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  streams = [];
});
afterEach(async () => {
  for (const s of streams) s.stop();
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
});

async function start(turns: Turn[] = [], options: StartWebOptions = {}): Promise<Web> {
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

const create = async (cwd: string = sb.cwd): Promise<string> => (await call("POST", "/api/sessions", { cwd })).data.sessionId;
const prompt = (id: string, text = "go") => call("POST", `/api/sessions/${id}/prompt`, { text });

interface Stream {
  status: number;
  /** `[event, data]` of every complete frame so far (comment lines left out). */
  frames(): [string, any][];
  /** The states reported for one session, in order. */
  states(id: string): string[];
  /** The server ended the stream. */
  ended: boolean;
  stop(): void;
}

/** Follows an event stream the way the app does: the token in the header. */
async function subscribe(path = "/api/events"): Promise<Stream> {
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
    status: res.status,
    frames,
    states: (id) => frames().flatMap(([event, data]) => (event === "session" && data.sessionId === id ? [data.state] : [])),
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

/** A clock the test moves by hand. */
function fakeClock() {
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
  return {
    timers,
    armed: (ms: number) => [...pending].filter((t) => t.ms === ms).length,
    advance(ms: number) {
      now += ms;
      for (const t of [...pending]) if (t.at <= now && pending.delete(t)) t.fn();
    },
  };
}

const writeTurns = (file = "a.txt"): Turn[] => [
  toolCallTurn([{ id: "w1", name: "write", args: { path: file, content: "x" } }]),
  textReply("done"),
];

/** Opens the session's own stream, as the app does when the person opens it, and allows the write. */
async function allow(id: string): Promise<void> {
  const session = await subscribe(`/api/sessions/${id}/events`);
  await waitFor(() => session.frames().some(([event]) => event === "permission"), "the replayed question");
  const question = session.frames().find(([event]) => event === "permission")![1] as { id: string };
  expect((await call("POST", `/api/sessions/${id}/permission`, { id: question.id, optionId: "allow_once" })).status).toBe(200);
}

describe("GET /api/events", () => {
  test("one prompt with one permission question: working, waiting, working, idle", async () => {
    await start(writeTurns());
    const all = await subscribe();
    expect(all.status).toBe(200);
    const id = await create();
    await waitFor(() => all.states(id).length === 1, "the new session");

    const turn = prompt(id);
    await waitFor(() => all.states(id).includes("waiting"), "waiting");
    await allow(id);
    expect((await turn).data.stopReason).toBe("end_turn");
    await waitFor(() => all.states(id).at(-1) === "idle" && all.states(id).length > 1, "idle again");

    expect(all.frames()).toEqual(
      ["idle", "working", "waiting", "working", "idle"].map((state) => ["session", { sessionId: id, cwd: sb.cwd, state }]),
    );
  });

  test("a new subscriber is told every live session; a closed one is removed, a resumed one comes back with its own folder", async () => {
    const other = join(sb.root, "other-project");
    await mkdir(other);
    await start([textReply("hello"), ...writeTurns()]);
    const stored = await create(other);
    await prompt(stored);
    const waiting = await create();
    const turn = prompt(waiting);
    await waitFor(() => web!.h.llm.calls === 2, "the model call");
    // No prompt yet, so no stored log: only the live registry knows this one.
    const fresh = await create(other);
    const listed = (await call("GET", "/api/sessions")).data.sessions as { sessionId: string }[];
    expect(listed.map((s) => s.sessionId)).not.toContain(fresh);

    const all = await subscribe();
    await waitFor(() => all.frames().length === 3 && all.states(waiting).at(-1) === "waiting", "the snapshot");
    expect(all.frames()).toEqual([
      ["session", { sessionId: stored, cwd: other, state: "idle" }],
      ["session", { sessionId: waiting, cwd: sb.cwd, state: "waiting" }],
      ["session", { sessionId: fresh, cwd: other, state: "idle" }],
    ]);

    await call("DELETE", `/api/sessions/${stored}`);
    await waitFor(() => all.frames().length === 4, "the removal");
    expect(all.frames()[3]).toEqual(["removed", { sessionId: stored }]);

    expect((await call("POST", "/api/sessions", { resumeId: stored })).status).toBe(200);
    await waitFor(() => all.frames().length === 5, "the resumed session");
    expect(all.frames()[4]).toEqual(["session", { sessionId: stored, cwd: other, state: "idle" }]);

    // Closing a session with an open question reports only that it is gone.
    await call("DELETE", `/api/sessions/${waiting}`);
    await turn;
    await waitFor(() => all.frames().length === 6, "the removal of the waiting session");
    expect((await call("GET", `/api/sessions/${fresh}`)).status).toBe(200);
    expect(all.frames().slice(5)).toEqual([["removed", { sessionId: waiting }]]);
  });

  test("it answers before setup, and the same stream reports sessions opened after it", async () => {
    await rm(join(sb.home, "config.toml"));
    await start([], { allowSetup: true, env: { ANTHROPIC_API_KEY: undefined } });
    expect((await call("POST", "/api/sessions", { cwd: sb.cwd })).status).toBe(409);
    const all = await subscribe();
    expect(all.status).toBe(200);
    expect((await call("POST", "/api/setup", { preset: "anthropic", model: "claude-sonnet-5-6", apiKey: "sk-first" })).status).toBe(200);
    const id = await create();
    await waitFor(() => all.states(id).length === 1, "the session");
    expect(all.frames()).toEqual([["session", { sessionId: id, cwd: sb.cwd, state: "idle" }]]);
  });

  test("it needs the token, and is a GET", async () => {
    await start();
    expect((await fetch(`${web!.base}/api/events`)).status).toBe(401);
    expect((await fetch(`${web!.base}/api/events?token=wrong`)).status).toBe(401);
    const query = await fetch(`${web!.base}/api/events?token=${web!.server.token}`);
    expect(query.status).toBe(200);
    expect(query.headers.get("content-type")).toBe("text/event-stream");
    await query.body!.cancel();
    expect((await call("POST", "/api/events", {})).status).toBe(405);
    expect((await call("GET", "/api/events/more")).status).toBe(404);
  });

  test("closing the server removes the sessions, ends the stream and refuses new ones", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const memory = fakeMemory();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const startMemory = memory.provider.start.bind(memory.provider);
    // Holds the close of the session, so the server can be asked something while it is closing.
    memory.provider.start = async (ctx) => {
      const session = await startMemory(ctx);
      const stop = session.stop.bind(session);
      session.stop = async () => {
        await gate;
        await stop();
      };
      return session;
    };
    await start([], { memory });
    const id = await create();
    const all = await subscribe();
    await waitFor(() => all.states(id).length === 1, "the snapshot");

    const closed = web!.server.close();
    try {
      await waitFor(() => all.frames().some(([event]) => event === "removed"), "the removal");
      expect((await call("GET", "/api/events")).status).toBe(503);
    } finally {
      release();
    }
    await closed;
    await waitFor(() => all.ended, "the end of the stream");
    expect(all.frames().at(-1)).toEqual(["removed", { sessionId: id }]);
    web = undefined;
  });
});

describe("a question in a session nobody has open", () => {
  test("waits past the timeout while /api/events is watched", async () => {
    const clock = fakeClock();
    await start(writeTurns(), { timers: clock.timers });
    const all = await subscribe();
    const id = await create();
    const turn = prompt(id);
    await waitFor(() => all.states(id).includes("waiting"), "waiting");

    expect(clock.armed(DEFAULT_ASK_TIMEOUT_MS)).toBe(0);
    clock.advance(SIX_MINUTES);

    await allow(id);
    expect((await turn).data.stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(true);
  });

  test("is cancelled when nobody watches at all (BUG-24)", async () => {
    const clock = fakeClock();
    await start(writeTurns(), { timers: clock.timers });
    const id = await create();
    const turn = prompt(id);
    await waitFor(() => clock.armed(DEFAULT_ASK_TIMEOUT_MS) === 1, "the timer");

    clock.advance(SIX_MINUTES);

    expect((await turn).data.stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(false);
  });

  test("starts its timer when the last watcher leaves, and stops it when one comes", async () => {
    const clock = fakeClock();
    await start(writeTurns(), { timers: clock.timers });
    const id = await create();
    const turn = prompt(id);
    await waitFor(() => clock.armed(DEFAULT_ASK_TIMEOUT_MS) === 1, "the timer with nobody there");

    const first = await subscribe();
    await waitFor(() => clock.armed(DEFAULT_ASK_TIMEOUT_MS) === 0, "the timer stopped");
    first.stop();
    await waitFor(() => clock.armed(DEFAULT_ASK_TIMEOUT_MS) === 1, "the timer again");
    clock.advance(SIX_MINUTES);

    expect((await turn).data.stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(false);
  });

  test("a watched server stream does not keep an idle session open", async () => {
    const clock = fakeClock();
    await start([], { timers: clock.timers, idleTimeoutMs: 999 });
    const all = await subscribe();
    const id = await create();
    await waitFor(() => clock.armed(999) === 1, "the idle timer");
    clock.advance(999);
    await waitFor(() => all.frames().length === 2, "the removal");
    expect(all.frames()[1]).toEqual(["removed", { sessionId: id }]);
    expect((await call("GET", `/api/sessions/${id}`)).status).toBe(404);
  });
});

describe("GET /api/sessions", () => {
  /** A stored session on disk, written `n` seconds after the others' epoch so the order is known. */
  async function stored(n: number): Promise<string> {
    const id = `old${String(n).padStart(5, "0")}`;
    const dir = sessionDir(sb.home, sb.cwd, id, Date.UTC(2026, 0, 1, 0, 0, n));
    await mkdir(dir, { recursive: true });
    await Bun.write(sessionLogPath(dir), `${JSON.stringify({ type: "session", id, cwd: sb.cwd })}\n`);
    return id;
  }

  test("gives 100 sessions by default, and pages with offset and limit", async () => {
    for (let n = 0; n < 101; n++) await stored(n);
    await start();
    const list = async (query: string) => (await call("GET", `/api/sessions${query}`)).data;

    const first = await list("");
    expect(first.sessions).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    const all = await list("?limit=200");
    expect(all.sessions).toHaveLength(101);
    expect(all.hasMore).toBe(false);
    const page = await list("?offset=99&limit=1");
    expect(page.sessions).toEqual([all.sessions[99]]);
    expect(page.hasMore).toBe(true);
    const last = await list("?offset=100&limit=5");
    expect(last.sessions).toEqual([all.sessions[100]]);
    expect(last.hasMore).toBe(false);
  });

  test("an offset or limit that is not a usable whole number is 400", async () => {
    await start();
    for (const query of ["limit=0", "limit=-1", "limit=2.5", "limit=all", "offset=-1", "offset=x"]) {
      const res = await call("GET", `/api/sessions?${query}`);
      expect([query, res.status]).toEqual([query, 400]);
      expect(res.data.error).toContain(query.split("=")[0]!);
    }
  });

  test("each entry says what its session is doing", async () => {
    const old = await stored(1);
    await start([textReply("hello"), ...writeTurns()]);
    const quiet = await create();
    await prompt(quiet);
    const asking = await create();
    const all = await subscribe();
    const turn = prompt(asking);
    await waitFor(() => all.states(asking).includes("waiting"), "waiting");

    const states = async () =>
      Object.fromEntries(
        ((await call("GET", "/api/sessions")).data.sessions as { sessionId: string; state: string }[]).map((s) => [s.sessionId, s.state]),
      );
    expect(await states()).toEqual({ [old]: "idle", [quiet]: "idle", [asking]: "waiting" });

    await allow(asking);
    await turn;
    expect(await states()).toEqual({ [old]: "idle", [quiet]: "idle", [asking]: "idle" });
  });
});
