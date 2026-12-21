import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/cli";
import {
  createTelegramHandler,
  parseTelegramAnswer,
  pollUpdates,
  splitTelegramText,
  type TelegramApiLike,
  type TelegramSessionLike,
} from "../../src/cli/telegram";
import type { PermissionRequest } from "../../src/core";
import { makeAgent } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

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
    const t0 = Date.now();
    await expect(pollUpdates(api, 0, outer.signal, 50)).rejects.toThrow("aborted");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(outer.signal.aborted).toBe(false); // the bot itself keeps running
    expect(seen?.aborted).toBe(true);
  });

  test("the default client timeout leaves headroom over the 30 s server long-poll", async () => {
    const { GET_UPDATES_TIMEOUT_MS } = await import("../../src/cli/telegram");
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
