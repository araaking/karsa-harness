import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/cli";
import {
  createTelegramApi,
  createTelegramHandler,
  parseTelegramAnswer,
  pollUpdates,
  splitTelegramText,
  type TelegramApiLike,
  type TelegramSessionLike,
} from "../../src/cli/frontends/telegram/telegram";
import type { AgentListener, AskUserAnswer, AskUserRequest, Message, PermissionRequest } from "../../src/core";
import { makeAgent, ok, toolWith } from "../support/agent-helpers";
import { textReply, throwingTurn, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";

class FakeApi implements TelegramApiLike {
  sent: { chat_id: number; text: string }[] = [];
  async request(method: string, payload: unknown): Promise<unknown> {
    if (method === "sendMessage") {
      const p = payload as { chat_id: number; text: string };
      this.sent.push(p);
    }
    return true;
  }
  texts(): string {
    return this.sent.map((s) => s.text).join("\n---\n");
  }
}

const msg = (chatId: number, text: string) => ({ message: { chat: { id: chatId }, text } });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function fakeFactory(turns: Parameters<typeof makeAgent>[0]) {
  const made: TelegramSessionLike[] = [];
  return {
    made,
    openSessionFor: async (): Promise<TelegramSessionLike> => {
      const h = makeAgent(turns);
      const s: TelegramSessionLike = {
        sessionId: h.agent.sessionId,
        agent: h.agent,
        async close() {},
      };
      made.push(s);
      return s;
    },
  };
}

function handler(api: FakeApi, factory: ReturnType<typeof fakeFactory>) {
  return createTelegramHandler({
    api,
    allowedChatIds: [42],
    listingCwd: "/work",
    home: "/none",
    maxTurns: 50,
    openSessionFor: factory.openSessionFor,
  });
}

describe("splitTelegramText", () => {
  test("never severs a surrogate pair at the chunk boundary", () => {
    const text = "a".repeat(4095) + "\u{1F600}" + "b".repeat(10);
    const parts = splitTelegramText(text);
    expect(parts.join("")).toBe(text);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(4096);
      const first = p.charCodeAt(0);
      const last = p.charCodeAt(p.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false); // no lone low surrogate at the start
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false); // no lone high surrogate at the end
    }
    expect(parts.some((p) => p.includes("\u{1F600}"))).toBe(true);
  });

  test("keeps short text whole, wraps long lines by characters, respects lines when they fit", () => {
    expect(splitTelegramText("hello")).toEqual(["hello"]);
    expect(splitTelegramText("")).toEqual([]);
    const long = "a".repeat(5000);
    const parts = splitTelegramText(long);
    expect(parts.map((p) => p.length)).toEqual([4096, 904]);
    expect(parts.join("")).toBe(long);
    const lines = "one\ntwo\nthree";
    expect(splitTelegramText(lines, 5)).toEqual(["one", "two", "three"]);
    expect(splitTelegramText("one\n\ntwo", 20)).toEqual(["one\n\ntwo"]);
  });
});

describe("parseTelegramAnswer", () => {
  const options = [
    { id: "allow_once", name: "Allow once", kind: "allow_once" as const },
    { id: "allow_always", name: "Always", kind: "allow_always" as const },
    { id: "allow_session", name: "Session", kind: "allow_always" as const },
    { id: "reject_once", name: "Reject", kind: "reject_once" as const },
  ];
  test("numbers, ids and y/a/s/n", () => {
    expect(parseTelegramAnswer("2", options)).toEqual({ outcome: "selected", optionId: "allow_always" });
    expect(parseTelegramAnswer("allow_session", options)).toEqual({ outcome: "selected", optionId: "allow_session" });
    expect(parseTelegramAnswer("y", options)).toEqual({ outcome: "selected", optionId: "allow_once" });
    expect(parseTelegramAnswer("a", options)).toEqual({ outcome: "selected", optionId: "allow_always" });
    expect(parseTelegramAnswer("s", options)).toEqual({ outcome: "selected", optionId: "allow_session" });
    expect(parseTelegramAnswer("n", options)).toEqual({ outcome: "selected", optionId: "reject_once" });
    expect(parseTelegramAnswer("maybe", options)).toBeUndefined();
    expect(parseTelegramAnswer("9", options)).toBeUndefined();
  });
});

describe("telegram handler", () => {
  test("a whitelisted GROUP still requires the sender in allowed_user_ids", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([textReply("hi")]);
    const h = createTelegramHandler({
      api,
      allowedChatIds: [42],
      allowedUserIds: [999],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: factory.openSessionFor,
    });
    const groupMsg = (fromId: number, text: string) => ({
      message: { chat: { id: 42, type: "group" }, from: { id: fromId }, text },
    });
    await h.handle(groupMsg(555, "hello"));
    expect(factory.made).toHaveLength(0); // unlisted member: no session, no tools
    expect(api.texts()).toContain("allowed_user_ids");
    await h.handle(groupMsg(999, "hello"));
    expect(factory.made).toHaveLength(1); // listed member works
    await h.close();
  });

  test("an unauthorized /cancel does not act", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([textReply("hi")]);
    const h = handler(api, factory);
    await h.handle(msg(7, "/cancel"));
    expect(factory.made).toHaveLength(0);
    expect(api.texts()).not.toContain("Cancelling");
    await h.close();
  });
  test("an unauthorized chat gets its id back and no session is created", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([textReply("hi")]);
    const h = handler(api, factory);
    await h.handle(msg(7, "hello"));
    expect(factory.made).toHaveLength(0);
    expect(api.texts()).toContain("Not authorized");
    expect(api.texts()).toContain("7");
    await h.close();
  });

  test("a plain message creates a session and replies with the final answer", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([textReply("the answer")]);
    const h = handler(api, factory);
    await h.handle(msg(42, "question"));
    expect(factory.made).toHaveLength(1);
    expect(api.texts()).toContain("the answer");
    await h.handle(msg(42, "/help"));
    expect(api.texts()).toContain("/new start a new session");
    await h.close();
  });

  test("a permission question is answered by the next chat message", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([textReply("unused")]);
    const h = handler(api, factory);
    const req: PermissionRequest = {
      id: "rq1",
      toolCallId: "c1",
      tool: "write",
      summary: "Write file x",
      options: [
        { id: "allow_once", name: "Allow once", kind: "allow_once" },
        { id: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    };
    const ask = h.askFor(42);
    const pending = ask(req, new AbortController().signal);
    await tick();
    expect(api.texts()).toContain("Permission needed: Write file x");
    expect(api.texts()).toContain("1) Allow once");
    await h.handle(msg(42, "1"));
    await expect(pending).resolves.toEqual({ outcome: "selected", optionId: "allow_once" });
    await h.close();
  });

  test("/cancel aborts a running prompt immediately", async () => {
    const api = new FakeApi();
    let aborted = false;
    let release!: () => void;
    const session: TelegramSessionLike = {
      sessionId: "sx",
      agent: {
        messages: [],
        abort() {
          aborted = true;
          release();
        },
        async prompt() {
          await new Promise<void>((r) => {
            release = r;
          });
          return { stopReason: "cancelled" as const };
        },
      },
      async close() {},
    };
    const h = createTelegramHandler({
      api,
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: async () => session,
    });
    const running = h.handle(msg(42, "long task"));
    await tick();
    await tick();
    await h.handle(msg(42, "/cancel"));
    expect(aborted).toBe(true);
    await running;
    await h.close();
  });
});

describe("karsa telegram command", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("without the token env var it fails clearly", async () => {
    await writeTestConfig(sb, { extra: '[telegram]\ntoken_env = "TG_TOKEN_X"\nallowed_chat_ids = [1]\n' });
    const h = makeHarness(sb, { env: { TG_TOKEN_X: undefined } });
    expect(await runCli(["telegram"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("TG_TOKEN_X");
  });
});

describe("telegram hardening (P0-7)", () => {
  test("BUG-20: a getUpdates that hangs is aborted client-side after the timeout", async () => {
    let seen: AbortSignal | undefined;
    const api: TelegramApiLike = {
      request(_method, _payload, signal) {
        seen = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    };
    const outer = new AbortController();
    await expect(pollUpdates(api, 0, outer.signal, 50)).rejects.toThrow("aborted");
    expect(outer.signal.aborted).toBe(false); // the bot itself keeps running
    expect(seen?.aborted).toBe(true);
  });

  test("the default client timeout leaves headroom over the 30 s server long-poll", async () => {
    const { GET_UPDATES_TIMEOUT_MS } = await import("../../src/cli/frontends/telegram/telegram");
    expect(GET_UPDATES_TIMEOUT_MS).toBe(45_000);
  });

  test("/resume refuses a file path", async () => {
    const api = new FakeApi();
    const f = fakeFactory([textReply("x")]);
    const hnd = handler(api, f);
    await hnd.handle(msg(42, "/resume /etc/passwd"));
    await hnd.handle(msg(42, "/resume ../x/session.jsonl"));
    expect(api.texts()).toContain("not a file path");
    expect(f.made).toHaveLength(0);
  });
});

const PERMISSION_OPTIONS = [
  { id: "allow_once", name: "Allow once", kind: "allow_once" as const },
  { id: "reject_once", name: "Reject", kind: "reject_once" as const },
];
const permission = (summary: string, detail?: string): PermissionRequest => ({
  id: summary,
  toolCallId: summary,
  tool: "bash",
  summary,
  options: PERMISSION_OPTIONS,
  ...(detail !== undefined ? { detail } : {}),
});

describe("F9: several questions in one chat", () => {
  test("the second waits for the first instead of cancelling it", async () => {
    const api = new FakeApi();
    const h = handler(api, fakeFactory([]));
    const signal = new AbortController().signal;
    const first = h.askFor(42)(permission("first"), signal);
    const second = h.askFor(42)(permission("second"), signal);
    await tick();
    expect(api.texts()).toContain("first");
    expect(api.texts()).not.toContain("second");
    await h.handle(msg(42, "y"));
    expect(await first).toEqual({ outcome: "selected", optionId: "allow_once" });
    await waitFor(() => api.texts().includes("second"), "the next question");
    await tick();
    await h.handle(msg(42, "n"));
    expect(await second).toEqual({ outcome: "selected", optionId: "reject_once" });
    await h.close();
  });

  test("an aborted turn withdraws every question without showing the next", async () => {
    const api = new FakeApi();
    const h = handler(api, fakeFactory([]));
    const abort = new AbortController();
    const first = h.askFor(42)(permission("first"), abort.signal);
    const second = h.askUserFor(42)({ question: "second?" }, abort.signal);
    await tick();
    abort.abort();
    expect(await first).toEqual({ outcome: "cancelled" });
    expect(await second).toEqual({ kind: "cancelled" });
    await tick();
    expect(api.texts()).not.toContain("second?");
    await h.close();
  });

  test("detail is sent whole, over several messages, without terminal controls", async () => {
    const api = new FakeApi();
    const h = handler(api, fakeFactory([]));
    const detail = Array.from({ length: 600 }, (_, i) => `echo line-${i} \u001b[2K`).join("\n");
    void h.askFor(42)(permission("run a script", detail), new AbortController().signal);
    await tick();
    expect(api.sent.length).toBeGreaterThan(1);
    const all = api.sent.map((s) => s.text).join("\n");
    for (let i = 0; i < 600; i++) expect(all).toContain(`echo line-${i} `);
    expect(all).not.toContain("\u001b");
    expect(api.sent.at(-1)!.text).toContain("1) Allow once");
    await h.close();
  });

  test("a question that could not be delivered whole is refused", async () => {
    const errors: string[] = [];
    let calls = 0;
    const h = createTelegramHandler({
      api: {
        async request() {
          if (++calls === 1) throw new Error("boom");
          return true;
        },
      },
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: fakeFactory([]).openSessionFor,
      onError: (m) => errors.push(m),
    });
    const outcome = await h.askFor(42)(permission("big", "x".repeat(5000)), new AbortController().signal);
    expect(outcome).toEqual({ outcome: "cancelled" });
    expect(calls).toBeGreaterThan(1); // the later chunks were still sent
    expect(errors.join()).toContain("boom");
    await h.close();
  });
});

describe("F10: the reply belongs to this turn", () => {
  test("a failed turn does not repeat the previous answer", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([
      textReply("ANSWER ONE"),
      async function* () {
        throw new Error("overloaded");
      },
    ]);
    const h = handler(api, factory);
    await h.handle(msg(42, "one"));
    api.sent = [];
    await h.handle(msg(42, "two"));
    expect(api.texts()).toContain("overloaded");
    expect(api.texts()).not.toContain("ANSWER ONE");
    await h.close();
  });
});

describe("F15: refusals, media and sending", () => {
  test("one refusal per chat and user per hour, for text only", async () => {
    const api = new FakeApi();
    let now = 0;
    const h = createTelegramHandler({
      api,
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: fakeFactory([]).openSessionFor,
      now: () => now,
    });
    await h.handle({ message: { chat: { id: 7 }, photo: [{}] } });
    expect(api.sent).toHaveLength(0);
    for (let i = 0; i < 5; i++) await h.handle(msg(7, "hello"));
    expect(api.sent).toHaveLength(1);
    now += 3_600_000;
    await h.handle(msg(7, "hello"));
    expect(api.sent).toHaveLength(2);
    await h.close();
  });

  test("an allowed photo or caption gets a short answer and starts nothing", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([]);
    const h = handler(api, factory);
    await h.handle({ message: { chat: { id: 42 }, photo: [{}] } });
    await h.handle({ message: { chat: { id: 42 }, document: {}, caption: "look" } });
    expect(api.sent).toHaveLength(2);
    expect(api.texts()).toContain("not supported yet");
    expect(factory.made).toHaveLength(0);
    await h.close();
  });

  test("a 429 is waited out once, and a failed chunk does not stop the next one", async () => {
    const waits: number[] = [];
    const tried: string[] = [];
    const h = createTelegramHandler({
      api: {
        async request(_method, payload) {
          const text = (payload as { text: string }).text;
          tried.push(text[0]!);
          if (text.startsWith("a") && tried.length === 1) throw Object.assign(new Error("429"), { retryAfterMs: 2000 });
          if (text.startsWith("b")) throw new Error("bad chunk");
          return true;
        },
      },
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: fakeFactory([]).openSessionFor,
      wait: async (ms) => void waits.push(ms),
    });
    await expect(h.sendText(42, ["a", "b", "c"].map((c) => c.repeat(4000)).join("\n"))).rejects.toThrow("bad chunk");
    expect(waits).toEqual([2000]);
    expect(tried).toEqual(["a", "a", "b", "c"]);
    await h.close();
  });
});

describe("typing indicator and status line", () => {
  function setup(outcome: "answer" | "throw") {
    const calls: { method: string; text?: string }[] = [];
    let tickTimer: (() => void) | undefined;
    let cancelled = 0;
    let finish!: () => void;
    let listener: AgentListener | undefined;
    const session: TelegramSessionLike = {
      sessionId: "s",
      agent: {
        messages: [],
        abort() {},
        subscribe(l) {
          listener = l;
          return () => (listener = undefined);
        },
        async prompt() {
          await new Promise<void>((r) => (finish = r));
          if (outcome === "throw") throw new Error("nope");
          return { stopReason: "end_turn" as const };
        },
      },
      async close() {},
    };
    const h = createTelegramHandler({
      api: {
        async request(method, payload) {
          calls.push({ method, text: (payload as { text?: string }).text });
          return { message_id: 9 };
        },
      },
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: async () => session,
      timers: {
        after: () => () => {},
        every: (ms, fn) => {
          expect(ms).toBe(4000);
          tickTimer = fn;
          return () => void cancelled++;
        },
      },
    });
    return {
      h,
      calls,
      methods: () => calls.map((c) => c.method),
      tick: () => tickTimer!(),
      tool: (toolName: string) => listener!({ type: "tool_execution_start", toolCallId: "c", toolName, args: {} }),
      finish: () => finish(),
      ready: () => waitFor(() => finish !== undefined, "the prompt"),
      cancelled: () => cancelled,
    };
  }

  test("typing every 4 s, one status line for a long turn, both gone at the end", async () => {
    const t = setup("answer");
    const running = t.h.handle(msg(42, "go"));
    await t.ready();
    expect(t.methods()).toEqual(["sendChatAction"]);
    t.tick();
    t.tick();
    expect(t.methods()).not.toContain("sendMessage");
    t.tool("bash");
    t.tick();
    await waitFor(() => t.methods().includes("sendMessage"), "the status line");
    t.tool("read");
    t.tick();
    t.tick();
    await waitFor(() => t.methods().includes("editMessageText"), "the update");
    t.finish();
    await running;
    expect(t.methods().filter((m) => m === "sendMessage")).toHaveLength(1);
    expect(t.methods().filter((m) => m === "editMessageText")).toHaveLength(1);
    expect(t.methods()).toContain("deleteMessage");
    expect(t.cancelled()).toBe(1);
    await t.h.close();
  });

  test("stopped when the prompt throws", async () => {
    const t = setup("throw");
    const running = t.h.handle(msg(42, "go"));
    await t.ready();
    t.finish();
    await running;
    expect(t.cancelled()).toBe(1);
    await t.h.close();
  });
});

/** A reply that is held back until `gate` resolves, so a test can act while the turn runs. */
const gatedReply = (text: string, gate: Promise<void>): Turn => () =>
  (async function* () {
    await gate;
    yield* textReply(text);
  })();

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

function handlerFor(api: TelegramApiLike, session: TelegramSessionLike, errors: string[] = []) {
  return createTelegramHandler({
    api,
    allowedChatIds: [42],
    listingCwd: "/work",
    home: "/none",
    maxTurns: 50,
    openSessionFor: async () => session,
    onError: (m) => errors.push(m),
  });
}

const sessionOf = (agent: TelegramSessionLike["agent"], extra: Partial<TelegramSessionLike> = {}): TelegramSessionLike => ({
  sessionId: "s",
  agent,
  async close() {},
  ...extra,
});

const answers = (api: FakeApi) => api.sent.map((s) => s.text).filter((t) => t !== "(follow-up queued)");

describe("BUG-52: one reply for every cycle of a prompt", () => {
  test("a prompt and its /queue follow-ups are all answered, in order, each as soon as it is done", async () => {
    const api = new FakeApi();
    const first = gate();
    const second = gate();
    const { agent } = makeAgent([
      gatedReply("ANSWER ONE", first.promise),
      gatedReply("ANSWER TWO", second.promise),
      textReply("ANSWER THREE"),
    ]);
    const h = handlerFor(api, sessionOf(agent));
    const running = h.handle(msg(42, "one"));
    await waitFor(() => agent.running, "the prompt");
    await h.handle(msg(42, "/queue two"));
    await h.handle(msg(42, "/queue three"));
    first.open();
    await waitFor(() => api.texts().includes("ANSWER ONE"), "the first answer before the follow-up is done");
    second.open();
    await running;
    expect(answers(api)).toEqual(["ANSWER ONE", "ANSWER TWO", "ANSWER THREE"]);
    await h.close();
  });

  test("how a cycle ended is told with that cycle's reply only", async () => {
    const api = new FakeApi();
    const first = gate();
    const { agent } = makeAgent([gatedReply("ANSWER ONE", first.promise), throwingTurn("overloaded")]);
    const h = handlerFor(api, sessionOf(agent));
    const running = h.handle(msg(42, "one"));
    await waitFor(() => agent.running, "the prompt");
    await h.handle(msg(42, "/queue two"));
    first.open();
    await running;
    const sent = answers(api);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe("ANSWER ONE");
    expect(sent[1]).toContain("overloaded");
    expect(sent[1]).not.toContain("ANSWER ONE");
    await h.close();
  });

  test("a /queue sent while /compact runs is answered too", async () => {
    const api = new FakeApi();
    const summary = gate();
    const text = (role: "user" | "assistant", t: string): Message => ({ role, content: [{ type: "text", text: t }] });
    const { agent } = makeAgent([textReply("ANSWER AFTER COMPACTION")], {
      limits: { compaction: { keepRecent: 4 } },
      compactWith: async () => {
        await summary.promise;
        return { summary: "S" };
      },
      resume: {
        messages: [
          text("user", "a".repeat(4000)),
          text("assistant", "b".repeat(4000)),
          ...Array.from({ length: 4 }, () => text("user", "c")),
        ],
        lastSeq: 0,
      },
    });
    const session = sessionOf(agent, {
      async dispatchLine() {
        await agent.compactNow();
        return { kind: "output", output: "Conversation compacted." };
      },
    });
    const h = handlerFor(api, session);
    const compacting = h.handle(msg(42, "/plan")); // opens the session
    await waitFor(() => agent.running, "the compaction");
    await h.handle(msg(42, "/queue next"));
    summary.open();
    await compacting;
    await waitFor(() => api.texts().includes("ANSWER AFTER COMPACTION"), "the queued answer");
    await h.close();
  });
});

describe("BUG-52: /queue with no turn running", () => {
  const prompts = (llm: ReturnType<typeof makeAgent>["llm"]) =>
    llm.requests.map((r) => r.messages.at(-1)!.content.map((c) => (c.type === "text" ? c.text : "")).join(""));

  test("the text is an ordinary prompt, as in chat", async () => {
    const api = new FakeApi();
    const { agent, llm } = makeAgent([textReply("ANSWER")]);
    const h = handlerFor(api, sessionOf(agent));
    await h.handle(msg(42, "/Queue do it\nplease"));
    expect(prompts(llm)).toEqual(["do it\nplease"]);
    expect(api.sent.map((s) => s.text)).toEqual(["ANSWER"]);
    await h.close();
  });

  test("sent while the session is still opening, it runs after the first prompt", async () => {
    const api = new FakeApi();
    const opening = gate();
    let opened = 0;
    const { agent, llm } = makeAgent([textReply("ANSWER ONE"), textReply("ANSWER TWO")]);
    const h = createTelegramHandler({
      api,
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: async () => {
        opened++;
        await opening.promise;
        return sessionOf(agent);
      },
    });
    const first = h.handle(msg(42, "one"));
    await waitFor(() => opened === 1, "the session to start opening");
    const second = h.handle(msg(42, "/queue two"));
    opening.open();
    await Promise.all([first, second]);
    expect(prompts(llm)).toEqual(["one", "two"]);
    expect(api.sent.map((s) => s.text)).toEqual(["ANSWER ONE", "ANSWER TWO"]);
    expect(opened).toBe(1);
    await h.close();
  });

  test("without text it shows the usage and opens nothing", async () => {
    const api = new FakeApi();
    const factory = fakeFactory([]);
    const h = handler(api, factory);
    await h.handle(msg(42, "/queue"));
    expect(api.sent.map((s) => s.text)).toEqual(["Usage: /queue <text>"]);
    expect(factory.made).toHaveLength(0);
    await h.close();
  });
});

describe("BUG-58: slash commands while a question is open", () => {
  /** A real agent whose one tool asks the user through the handler. */
  function asking(req: AskUserRequest, commandNames: string[] = []) {
    const api = new FakeApi();
    const got: AskUserAnswer[] = [];
    let h!: ReturnType<typeof handlerFor>;
    const ask = toolWith("ask", async (_id, _params, signal) => {
      got.push(await h.askUserFor(42)(req, signal!));
      return ok("noted");
    });
    const { agent } = makeAgent([toolCallTurn([{ id: "c1", name: "ask", args: {} }]), textReply("DONE"), textReply("LATER")], {
      tools: [ask],
    });
    h = handlerFor(api, sessionOf(agent, { commandNames: () => commandNames }));
    return {
      api,
      agent,
      got,
      h,
      async start() {
        const running = h.handle(msg(42, "go"));
        await waitFor(() => api.texts().includes("Question:"), "the question");
        await tick();
        return { running };
      },
    };
  }

  test("/help answers at once, the question stays open and can still be answered", async () => {
    const t = asking({ question: "Which colour?" });
    const { running } = await t.start();
    await t.h.handle(msg(42, "/help"));
    expect(t.api.texts()).toContain("/new start a new session");
    expect(t.got).toEqual([]);
    await t.h.handle(msg(42, "blue"));
    await running;
    expect(t.got).toEqual([{ kind: "text", text: "blue" }]);
    expect(t.api.texts()).toContain("DONE");
    await t.h.close();
  });

  test("with options only, a command does not cancel the question", async () => {
    const t = asking({ question: "Pick", options: [{ id: "a", label: "A" }], allowFreeText: false });
    const { running } = await t.start();
    await t.h.handle(msg(42, "/Help"));
    expect(t.got).toEqual([]);
    await t.h.handle(msg(42, "1"));
    await running;
    expect(t.got).toEqual([{ kind: "option", id: "a" }]);
    await t.h.close();
  });

  test("/cancel still cancels the question and the turn", async () => {
    const t = asking({ question: "Which colour?" });
    const { running } = await t.start();
    await t.h.handle(msg(42, "/cancel"));
    await running;
    expect(t.got).toEqual([{ kind: "cancelled" }]);
    expect(t.api.texts()).not.toContain("DONE");
    await t.h.close();
  });

  test("a command that needs the turn to end says so and runs after it", async () => {
    const t = asking({ question: "Which colour?" });
    const { running } = await t.start();
    const later = t.h.handle(msg(42, "/new"));
    await waitFor(() => t.api.texts().includes("/new runs after the current turn"), "the notice");
    expect(t.got).toEqual([]);
    expect(t.api.texts()).not.toContain("New session");
    await t.h.handle(msg(42, "blue"));
    await running;
    await later;
    expect(t.api.texts()).toContain("New session");
    await t.h.close();
  });

  test("waiting commands keep their order when the notice is slow to send", async () => {
    const t = asking({ question: "Which colour?" });
    const { running } = await t.start();
    const notice = gate();
    const send = t.api.request.bind(t.api);
    t.api.request = async (method, payload) => {
      if (String((payload as { text?: string }).text).startsWith("/resume runs")) await notice.promise;
      return send(method, payload);
    };
    const resume = t.h.handle(msg(42, "/resume"));
    const fresh = t.h.handle(msg(42, "/new"));
    await tick();
    notice.open();
    await t.h.handle(msg(42, "blue"));
    await Promise.all([running, resume, fresh]);
    const at = (part: string) => t.api.sent.findIndex((s) => s.text.startsWith(part));
    expect(at("Usage: /resume")).toBeGreaterThan(-1);
    expect(at("Usage: /resume")).toBeLessThan(at("New session"));
    await t.h.close();
  });

  test("a custom command and /queue are not taken as the answer", async () => {
    const t = asking({ question: "Which colour?" }, ["review"]);
    const { running } = await t.start();
    const later = t.h.handle(msg(42, "/review now"));
    await t.h.handle(msg(42, "/queue more"));
    expect(t.api.texts()).toContain("(follow-up queued)");
    expect(t.got).toEqual([]);
    await t.h.handle(msg(42, "blue"));
    await running;
    await later;
    await t.h.close();
  });

  test("text that only looks like a command is still an answer", async () => {
    const t = asking({ question: "Where?" });
    const { running } = await t.start();
    await t.h.handle(msg(42, "/tmp"));
    await running;
    expect(t.got).toEqual([{ kind: "text", text: "/tmp" }]);
    await t.h.close();
  });
});

describe("IMP-06: every Bot API request is bounded", () => {
  const TOKEN = "123456:SECRET-TOKEN";
  const servers: { stop(force?: boolean): unknown }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  /** A local Bot API stand-in, and a fetch that sends the client's requests to it. */
  function botServer(answer: (method: string, body: Record<string, unknown>) => Response | Promise<Response>) {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => answer(new URL(req.url).pathname.split("/").at(-1)!, (await req.json()) as Record<string, unknown>),
    });
    servers.push(server);
    const fetchFn = ((url: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${server.port}${new URL(url).pathname}`, init)) as typeof fetch;
    return fetchFn;
  }
  const never = () => new Promise<Response>(() => {});

  test("a send that is never answered fails after the timeout and the chat's queue goes on", async () => {
    const delivered: string[] = [];
    let sends = 0;
    const fetchFn = botServer((method, body) => {
      if (method === "sendMessage") {
        if (++sends === 1) return never();
        delivered.push(String(body.text));
      }
      return Response.json({ ok: true, result: { message_id: sends } });
    });
    const errors: string[] = [];
    const { agent } = makeAgent([textReply("ANSWER ONE"), textReply("ANSWER TWO")]);
    const h = handlerFor(createTelegramApi(TOKEN, fetchFn, 100), sessionOf(agent), errors);
    const first = h.handle(msg(42, "one"));
    const second = h.handle(msg(42, "two"));
    await Promise.all([first, second]);
    expect(delivered).toEqual(["ANSWER TWO"]);
    expect(errors.join("\n")).toContain("Telegram sendMessage failed: no answer within 0.1 s");
    expect(errors.join("\n")).not.toContain("SECRET-TOKEN");
    expect(errors.join("\n")).not.toContain("api.telegram.org");
    await h.close();
  });

  test("a reply whose body never ends is a failure, not a success", async () => {
    const fetchFn = botServer(
      () =>
        new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"ok":true,')) }), {
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(createTelegramApi(TOKEN, fetchFn, 100).request("sendMessage", {})).rejects.toThrow("no answer within");
  });

  test("the default limit of a request is 30 s", async () => {
    const { REQUEST_TIMEOUT_MS } = await import("../../src/cli/frontends/telegram/telegram");
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  test("the caller's signal still aborts, and getUpdates has the long-poll's own limit", async () => {
    const slow = botServer(async () => {
      await new Promise((r) => setTimeout(r, 120));
      return Response.json({ ok: true, result: [] });
    });
    const api = createTelegramApi(TOKEN, slow, 30);
    await expect(api.request("getUpdates", {})).resolves.toEqual([]);
    await expect(api.request("sendMessage", {})).rejects.toThrow("no answer within");
    const stop = new AbortController();
    const pending = createTelegramApi(TOKEN, botServer(never)).request("sendMessage", {}, stop.signal);
    stop.abort();
    await expect(pending).rejects.toThrow("Telegram sendMessage failed");
  });

  test("a network error never quotes the URL, which holds the token", async () => {
    const fetchFn = (async (url: string) => {
      throw new Error(`Unable to connect to ${url}`);
    }) as unknown as typeof fetch;
    const failure = await createTelegramApi(TOKEN, fetchFn)
      .request("sendMessage", {})
      .catch((e: Error) => e);
    expect((failure as Error).message).toContain("Telegram sendMessage failed");
    expect((failure as Error).message).not.toContain("SECRET-TOKEN");
  });

  test("a status line that hangs does not pile up requests", async () => {
    const release = gate();
    const done = gate();
    let statusSends = 0;
    let tickTimer: (() => void) | undefined;
    const h = createTelegramHandler({
      api: {
        async request(method) {
          if (method === "sendMessage") {
            statusSends++;
            await release.promise;
            throw new Error("timed out");
          }
          return true;
        },
      },
      allowedChatIds: [42],
      listingCwd: "/work",
      home: "/none",
      maxTurns: 50,
      openSessionFor: async () =>
        sessionOf({
          messages: [],
          abort() {},
          async prompt() {
            await done.promise;
            return { stopReason: "end_turn" as const };
          },
        }),
      timers: { after: () => () => {}, every: (_ms, fn) => ((tickTimer = fn), () => {}) },
    });
    const running = h.handle(msg(42, "go"));
    await waitFor(() => tickTimer !== undefined, "the progress timer");
    for (let i = 0; i < 20; i++) tickTimer!();
    await tick();
    done.open();
    release.open();
    await running;
    expect(statusSends).toBe(1);
    await h.close();
  });
});
