// Saving the setup again while sessions are open: none of them goes on with the old provider or key.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import * as sessionCommands from "../../src/cli/session/session-commands";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { onlyFakes, pathEnv } from "../support/fake-program";
import { ENGINE_TOML, engineFixture } from "./engine-support";
import { fakeMemory, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

/** The key variables of this machine's own shell must not leak into a test. */
const NO_KEYS = {
  ANTHROPIC_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  DEEPSEEK_API_KEY: undefined,
  AI_GATEWAY_API_KEY: undefined,
  KARSA_CUSTOM_API_KEY: undefined,
};

let sb: Sandbox;
let web: Web | undefined;
let streams: Stream[];
/** The settings each model call was made with, in order. */
let used: { key: string; baseUrl: string | undefined }[];

beforeEach(async () => {
  sb = await makeSandbox();
  streams = [];
  used = [];
});
afterEach(async () => {
  for (const s of streams) s.stop();
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
});

async function start(turns: Turn[], options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, turns, { allowSetup: true, ...options, env: { ...NO_KEYS, ...options.env } });
  // Every reload copies these deps, so a session made after a save records here too.
  const { llm } = web.h;
  web.h.deps.createLlmClient = (config, key) => ({
    stream(request, signal) {
      used.push({ key, baseUrl: config.baseUrl });
      return llm.stream(request, signal);
    },
  });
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

async function save(apiKey: string, preset = "anthropic"): Promise<void> {
  const res = await call("POST", "/api/setup", { preset, model: "claude-sonnet-5-6", ...(apiKey ? { apiKey } : {}) });
  expect(res.status).toBe(200);
}

const create = async (): Promise<string> => (await call("POST", "/api/sessions", { cwd: sb.cwd })).data.sessionId;
const send = (id: string, text: string, more: Record<string, unknown> = {}) =>
  call("POST", `/api/sessions/${id}/prompt`, { text, ...more });
const view = (id: string) => call("GET", `/api/sessions/${id}`);
const keys = () => used.map((u) => u.key);
const sentTo = (turn: number) => JSON.stringify(web!.h.llm.requests[turn]!.messages);

interface Stream {
  /** `[event, data]` of every complete frame so far (comment lines left out). */
  frames(): [string, any][];
  names(): string[];
  ended: boolean;
  stop(): void;
}

async function subscribe(path: string): Promise<Stream> {
  const abort = new AbortController();
  const res = await fetch(`${web!.base}${path}`, { headers: { "x-karsa-token": web!.server.token }, signal: abort.signal });
  expect(res.status).toBe(200);
  let text = "";
  const frames = (): [string, any][] =>
    text
      .split("\n\n")
      .slice(0, -1)
      .flatMap((frame): [string, any][] => {
        const m = /^event: (.*)\ndata: (.*)$/.exec(frame);
        return m ? [[m[1]!, JSON.parse(m[2]!)]] : [];
      });
  const stream: Stream = { frames, names: () => frames().map(([event]) => event), ended: false, stop: () => abort.abort() };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) text += decoder.decode(chunk, { stream: true });
    stream.ended = true;
  })().catch(() => {});
  streams.push(stream);
  return stream;
}

/** A promise and the function that resolves it. */
function gate(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** A model turn that waits for `release`, then answers. */
function held(): { turn: Turn; release(): void } {
  const { wait, open } = gate();
  return {
    turn: async function* () {
      await wait;
      yield* textReply("done");
    },
    release: open,
  };
}

describe("saving the setup again", () => {
  test("setup, chat, change setup, chat again in the same session", async () => {
    await start([textReply("one"), textReply("two")]);
    await save("sk-first");
    const id = await create();
    expect((await send(id, "hello")).data.stopReason).toBe("end_turn");
    await save("sk-second");
    expect(await send(id, "again")).toMatchObject({ status: 200, data: { stopReason: "end_turn" } });
    expect(keys()).toEqual(["sk-first", "sk-second"]);
    // The same conversation, not a new one.
    expect(sentTo(1)).toContain("hello");
    expect((await call("GET", `/api/sessions/${id}/history`)).data.items.map((i: any) => i.text)).toEqual(["hello", "one", "again", "two"]);
  });

  test("an idle session is closed at once, without an exit review, and resumes on the new key", async () => {
    await start([textReply("one"), textReply("two")]);
    await save("sk-first");
    const id = await create();
    await send(id, "hello");
    const all = await subscribe("/api/events");
    const stream = await subscribe(`/api/sessions/${id}/events`);

    await save("sk-second");
    await waitFor(() => stream.ended && all.names().includes("removed"), "the session to be closed");
    expect(stream.names()).toEqual(["closed"]);
    expect(all.frames().at(-1)).toEqual(["removed", { sessionId: id }]);
    expect((await view(id)).status).toBe(404);
    expect(web!.h.llm.calls).toBe(1);

    expect(await call("POST", "/api/sessions", { resumeId: id })).toMatchObject({ status: 200, data: { sessionId: id } });
    await send(id, "again");
    expect(keys()).toEqual(["sk-first", "sk-second"]);
  });

  test("switching to Ollama sends the next message of an open session there, without the cloud key", async () => {
    await start([textReply("one"), textReply("two")]);
    await save("sk-first");
    const id = await create();
    await send(id, "hello");
    await save("", "ollama");
    expect((await send(id, "private")).status).toBe(200);
    expect(used).toEqual([
      { key: "sk-first", baseUrl: undefined },
      { key: "", baseUrl: "http://localhost:11434/v1" },
    ]);
  });

  test("DELETE of a session a save closed forgets it: a prompt does not bring it back", async () => {
    await start([textReply("one")]);
    await save("sk-first");
    const id = await create();
    await save("sk-second");
    expect(await call("DELETE", `/api/sessions/${id}`)).toMatchObject({ status: 200, data: { ok: true } });
    expect((await send(id, "hello")).status).toBe(404);
    expect((await call("DELETE", `/api/sessions/${id}`)).status).toBe(404);
    expect(keys()).toEqual([]);
  });

  test("DELETE while a prompt is bringing it back leaves it closed", async () => {
    await start([textReply("one")]);
    await save("sk-first");
    const id = await create();
    await save("sk-second");
    const sending = send(id, "hello");
    const deleted = await call("DELETE", `/api/sessions/${id}`);
    await sending;
    expect(deleted.status).toBe(200);
    expect((await view(id)).status).toBe(404);
    expect((await send(id, "again")).status).toBe(404);
  });

  test("a session that was never prompted keeps its id", async () => {
    await start([textReply("one"), textReply("two")]);
    await save("sk-first");
    const byPrompt = await create();
    const byResume = (await call("POST", "/api/sessions", { cwd: sb.cwd, mode: "minimal" })).data.sessionId as string;
    await save("sk-second");

    expect((await send(byPrompt, "hello")).status).toBe(200);
    expect(await call("POST", "/api/sessions", { resumeId: byResume })).toMatchObject({ status: 200, data: { sessionId: byResume } });
    expect((await view(byResume)).data.mode).toBe("minimal");
    expect((await send(byResume, "hi")).status).toBe(200);
    expect(keys()).toEqual(["sk-second", "sk-second"]);
    // One stored session for the id: it is found again after it is closed.
    await call("DELETE", `/api/sessions/${byPrompt}`);
    expect((await call("GET", `/api/sessions/${byPrompt}/history`)).data.items.map((i: any) => i.text)).toEqual(["hello", "one"]);
    expect((await call("POST", "/api/sessions", { resumeId: byPrompt })).status).toBe(200);
    const stored = await Array.fromAsync(new Bun.Glob("sessions/*/*").scan({ cwd: sb.home, onlyFiles: false }));
    expect(stored).toHaveLength(2);
  });

  test("a busy session finishes its turn, takes nothing more, and is closed when it is done", async () => {
    const model = held();
    await start([model.turn, textReply("two")]);
    await save("sk-first");
    const id = await create();
    const all = await subscribe("/api/events");
    const stream = await subscribe(`/api/sessions/${id}/events`);
    expect((await send(id, "hello", { wait: false })).status).toBe(202);
    await waitFor(() => web!.h.llm.calls === 1, "the model call");

    await save("sk-second");
    expect((await view(id)).data.state).toBe("working");
    // Neither steered into the old turn nor run by an old command.
    for (const text of ["private", "/compact"]) {
      expect(await send(id, text)).toMatchObject({ status: 409, data: { code: "config_changed" } });
    }
    expect(stream.names()).not.toContain("closed");

    model.release();
    await waitFor(() => stream.ended && all.names().includes("removed"), "the session to be closed");
    expect(stream.names().slice(-2)).toEqual(["turn_result", "closed"]);
    expect(stream.frames().at(-2)![1]).toEqual({ stopReason: "end_turn" });

    expect((await send(id, "again")).status).toBe(200);
    expect(keys()).toEqual(["sk-first", "sk-second"]);
    expect(sentTo(1)).not.toContain("private");
  });

  test("a waiting request still gets its answer before the session is closed", async () => {
    const model = held();
    await start([model.turn, textReply("two")]);
    await save("sk-first");
    const id = await create();
    const turn = send(id, "hello");
    await waitFor(() => web!.h.llm.calls === 1, "the model call");
    await save("sk-second");
    model.release();
    expect(await turn).toMatchObject({ status: 200, data: { stopReason: "end_turn" } });
    expect((await view(id)).status).toBe(404);
  });

  test("a session that waits for an answer is closed after the turn the answer finishes", async () => {
    await start([toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "x" } }]), textReply("done"), textReply("two")]);
    await save("sk-first");
    const id = await create();
    const stream = await subscribe(`/api/sessions/${id}/events`);
    await send(id, "write it", { wait: false });
    await waitFor(() => stream.names().includes("permission"), "the question");

    await save("sk-second");
    expect((await view(id)).data.state).toBe("waiting");
    const question = stream.frames().find(([event]) => event === "permission")![1] as { id: string };
    expect((await call("POST", `/api/sessions/${id}/permission`, { id: question.id, optionId: "allow_once" })).status).toBe(200);
    await waitFor(() => stream.ended, "the session to be closed");
    expect(stream.names().at(-2)).toBe("turn_result");

    await send(id, "again");
    // The turn that was running stays on its own key, all of it.
    expect(keys()).toEqual(["sk-first", "sk-first", "sk-second"]);
  });

  test("a session that is still starting is made from the new config", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const memory = fakeMemory();
    const inner = memory.provider.start.bind(memory.provider);
    const starting = gate();
    let starts = 0;
    memory.provider.start = async (ctx) => {
      if (++starts === 1) await starting.wait;
      return inner(ctx);
    };
    await start([textReply("one")], { memory });

    const opening = create();
    await waitFor(() => starts === 1, "the start");
    await save("sk-new");
    starting.open();
    const id = await opening;
    expect((await send(id, "hello")).status).toBe(200);
    expect(keys()).toEqual(["sk-new"]);
    // The one made from the old config was stopped.
    expect(memory.calls.stops).toBe(1);
  });

  test("a prompt whose body arrives after the save runs on the new config", async () => {
    await start([textReply("one"), textReply("two")]);
    await save("sk-first");
    const id = await create();
    await send(id, "hello");

    const url = new URL(`${web!.base}/api/sessions/${id}/prompt`);
    const req = httpRequest(url, { method: "POST", headers: webHeaders(web!.server.token) });
    const answered = new Promise<number>((resolve, reject) => {
      req.on("response", (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
    });
    req.write('{"text":');
    await Bun.sleep(50); // the server has the headers and waits for the rest
    await save("sk-second");
    req.end('"again"}');
    expect(await answered).toBe(200);
    expect(keys()).toEqual(["sk-first", "sk-second"]);
  });

  test("a save while the line is being read as a command starts no turn on the old config", async () => {
    await start([textReply("one")]);
    await save("sk-first");
    const id = await create();
    const real = sessionCommands.dispatchLine;
    let saves = 0;
    const spy = spyOn(sessionCommands, "dispatchLine").mockImplementation(async (registry, text, context) => {
      if (saves++ === 0) await save("sk-second");
      return real(registry, text, context);
    });
    try {
      expect((await send(id, "hello")).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(saves).toBe(2);
    expect(keys()).toEqual(["sk-second"]);
  });

  test("a failed save leaves the open sessions as they are", async () => {
    await start([textReply("one")]);
    await save("sk-first");
    const id = await create();
    expect((await call("POST", "/api/setup", { preset: "anthropic", model: " " })).status).toBe(400);
    expect((await view(id)).status).toBe(200);
  });

  test("an id that never existed is still 404", async () => {
    await start([]);
    await save("sk-first");
    expect((await send("nope", "hello")).status).toBe(404);
  });
});

const patch = (id: string, body: Record<string, unknown>) => call("PATCH", `/api/sessions/${id}`, body);
const resume = (resumeId: string, more: Record<string, unknown> = {}) => call("POST", "/api/sessions", { resumeId, ...more });
const offered = (turn: number) => web!.h.llm.requests[turn]!.tools!.map((t) => t.name);

/** The ways a session closed by a save comes back. */
const REOPEN = {
  "a prompt": async (id: string) => expect((await send(id, "again")).status).toBe(200),
  resumeId: async (id: string) => expect(await resume(id)).toMatchObject({ status: 200, data: { sessionId: id } }),
};
const CASES = [true, false].flatMap((prompted) =>
  (["a prompt", "resumeId"] as const).map((by) => [prompted ? "prompted" : "never prompted", by, prompted] as const),
);

/** A session on the first key, set up by `before`, closed by a second save. */
async function savedOver(prompted: boolean, before: (id: string) => Promise<unknown>, body: Record<string, unknown> = {}) {
  await save("sk-first");
  const id = (await call("POST", "/api/sessions", { cwd: sb.cwd, ...body })).data.sessionId as string;
  if (prompted) expect((await send(id, "hello")).status).toBe(200);
  await before(id);
  await save("sk-second");
  expect((await view(id)).status).toBe(404);
  return id;
}

/** The session's switches that restrict the model or were chosen for it. */
const SETTINGS = [
  { name: "work mode", set: (id: string) => send(id, "/mode minimal"), read: async (id: string) => (await view(id)).data.mode, want: "minimal" },
  { name: "permission mode", set: (id: string) => patch(id, { permissionMode: "strict" }), read: async (id: string) => (await view(id)).data.permissionMode, want: "strict" },
  { name: "plan mode", set: (id: string) => send(id, "/plan on"), read: async (id: string) => (await send(id, "/plan status")).data.output, want: "Plan mode is on." },
  { name: "effort", set: (id: string) => patch(id, { effort: "high" }), read: async (id: string) => (await view(id)).data.effort, want: "high" },
];

describe("a session reopened after a save keeps", () => {
  describe.each(SETTINGS)("its $name", ({ set, read, want }) => {
    test.each(CASES)("%s, reopened by %s", async (_what, by, prompted) => {
      await start([textReply("one"), textReply("two")]);
      const id = await savedOver(prompted, set);
      await REOPEN[by](id);
      expect(await read(id)).toBe(want);
    });
  });

  test("not an effort nobody chose: the new config's", async () => {
    await writeTestConfig(sb, { llmExtra: 'effort = "high"\n' });
    await start([textReply("one")]);
    const id = await create();
    const before = (await view(id)).data;
    expect(before.effort).toBe("high");
    // The same model name on another provider; the save writes no effort.
    const same = { preset: "anthropic", model: before.model, apiKey: "sk-second" };
    expect((await call("POST", "/api/setup", same)).status).toBe(200);
    await resume(id);
    expect((await view(id)).data).toMatchObject({ model: before.model, effort: "off" });
  });

  test("not an effort chosen for a model the session does not run any more", async () => {
    await start([textReply("one")]);
    await save("sk-first");
    const id = await create();
    await patch(id, { effort: "high" });
    const other = { preset: "anthropic", model: "claude-opus-5-6", apiKey: "sk-second" };
    expect((await call("POST", "/api/setup", other)).status).toBe(200);
    await resume(id);
    expect((await view(id)).data).toMatchObject({ model: "claude-opus-5-6", effort: "off" });
  });

  test("the tools a minimal, strict session is offered", async () => {
    await start([textReply("one"), textReply("two")]);
    const id = await savedOver(true, (id) => patch(id, { permissionMode: "strict" }), { mode: "minimal" });
    await send(id, "again");
    expect(offered(1)).toEqual(offered(0));
    for (const tool of ["write", "edit", "bash"]) expect(offered(1)).not.toContain(tool);
    expect((await view(id)).data).toMatchObject({ mode: "minimal", permissionMode: "strict" });
  });

  test("plan mode blocking a write that the permission mode would not ask about", async () => {
    await writeTestConfig(sb, { extra: '[permissions]\ndefault_mode = "auto"\n' });
    await start([textReply("one"), toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "x" } }]), textReply("two")]);
    const id = await savedOver(true, (id) => send(id, "/plan on"));
    await send(id, "write it");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(false);
    expect(sentTo(2)).toContain("plan mode");
  });

  test("its settings also when it is found as the last one", async () => {
    await start([textReply("one")]);
    const id = await savedOver(true, (id) => send(id, "/plan on"));
    expect(await resume("last")).toMatchObject({ status: 200, data: { sessionId: id } });
    expect((await send(id, "/plan status")).data.output).toBe("Plan mode is on.");
  });

  test("the mode a request names over the one it had", async () => {
    await start([textReply("one")]);
    const id = await savedOver(true, (id) => patch(id, { permissionMode: "strict" }), { mode: "minimal" });
    await resume(id, { mode: "standard" });
    expect((await view(id)).data).toMatchObject({ mode: "standard", permissionMode: "strict" });
  });

  test.each(CASES)("no more than it had when its mode is gone: %s, reopened by %s", async (_what, by, prompted) => {
    await writeTestConfig(sb, { extra: '[modes.careful]\ngroups = ["read"]\n' });
    await start([textReply("one"), textReply("two")]);
    const id = await savedOver(
      prompted,
      async () => {
        const path = join(sb.home, "config.toml");
        const text = await readFile(path, "utf8");
        const without = text.replace(/\[modes\.careful\][^[]*\[[^\]]*\]\n/, "");
        expect(without).not.toContain("careful");
        await Bun.write(path, without);
      },
      { mode: "careful" },
    );
    await REOPEN[by](id);
    expect((await view(id)).data).toMatchObject({ mode: "minimal", permissionMode: "strict" });
    const stream = await subscribe(`/api/sessions/${id}/events`);
    await waitFor(() => stream.names().includes("notice"), "the notice");
    expect(stream.frames().find(([event]) => event === "notice")![1]).toContain('mode "careful" is not in the config');
    expect(web!.h.err.text()).toContain('mode "careful" is not in the config');
  });

  test("a Karsa session never prompted is not reopened by an external engine, which cannot keep its restrictions", async () => {
    const fx = await engineFixture({ extra: "" });
    try {
      sb = fx.sb;
      await start([], {
        env: { ...pathEnv(onlyFakes(fx.bin)), FAKE_CLAUDE_LOG: fx.logPath, FAKE_CLAUDE_STATE: fx.statePath, FAKE_CLAUDE_SCRIPT: fx.scriptPath },
      });
      const id = await savedOver(false, async (id) => {
        await send(id, "/plan on");
        await appendFile(join(sb.home, "config.toml"), `\n${ENGINE_TOML}`);
      });
      for (const res of [await send(id, "again"), await resume(id)]) {
        expect(res).toMatchObject({ status: 409, data: { error: expect.stringContaining("restrictions") } });
      }
      expect(fx.runs()).toEqual([]);
    } finally {
      await web?.server.close();
      web = undefined;
      await fx.cleanup();
    }
  });
});

describe("git commands after a save", () => {
  const writeGitConfig = () => toolCallTurn([{ id: "w1", name: "write", args: { path: ".git/config", content: "[core]\n" } }]);
  const gitStatus = () => toolCallTurn([{ id: "g1", name: "bash", args: { command: "git status" } }]);

  /** Writes into `.git/`, which the person allows once. */
  async function touchRepoConfig(id: string): Promise<void> {
    const stream = await subscribe(`/api/sessions/${id}/events`);
    await send(id, "write it", { wait: false });
    await waitFor(() => stream.names().includes("permission"), "the question about .git");
    const question = stream.frames().find(([event]) => event === "permission")![1] as { id: string };
    await call("POST", `/api/sessions/${id}/permission`, { id: question.id, optionId: "allow_once" });
    await waitFor(() => stream.names().includes("turn_result"), "the write");
    stream.stop();
  }

  /** Prompts the turn that runs `git status`, and says whether the person was asked about it. */
  async function asksAboutGit(id: string): Promise<boolean> {
    const all = await subscribe("/api/events");
    expect((await send(id, "status", { wait: false })).status).toBe(202);
    const states = () => all.frames().flatMap(([event, data]) => (event === "session" && data.sessionId === id ? [data.state] : []));
    await waitFor(() => states().includes("waiting") || (states().includes("working") && states().at(-1) === "idle"), "the turn");
    return states().includes("waiting");
  }

  test.each(["a prompt", "resumeId"] as const)("are still asked about once the session wrote into .git/, reopened by %s", async (by) => {
    await start([writeGitConfig(), textReply("done"), gitStatus(), textReply("two")]);
    await save("sk-first");
    const id = await create();
    await touchRepoConfig(id);
    await save("sk-second");
    // A second save before anyone comes back must not lose it either.
    await save("sk-third");
    if (by === "resumeId") expect((await resume(id)).status).toBe(200);
    expect(await asksAboutGit(id)).toBe(true);
  });

  test("run unasked after a save when the session never touched it", async () => {
    await start([textReply("done"), gitStatus(), textReply("two")]);
    await save("sk-first");
    const id = await create();
    await send(id, "hello");
    await save("sk-second");
    expect(await asksAboutGit(id)).toBe(false);
  });
});
