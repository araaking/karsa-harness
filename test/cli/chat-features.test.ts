// Composer-first start, paste during a turn, /diff with its change line, /handoff, and the one
// slash pipeline of the session host.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost } from "../../src/cli/session/session-host";
import { createTelegramHandler } from "../../src/cli/frontends/telegram/telegram-handler";
import { sessionDir, sessionLogPath } from "../../src/config";
import { readSpend } from "../../src/cli/store/spend";
import type { LlmRequest } from "../../src/llm/types";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { fakeMemory, makeHarness, makeSandbox, scriptedStdin, sessionFolder, waitFor, writeTestConfig, type FakeMemory, type HarnessOptions, type Sandbox } from "./helpers";
import { fakeTty, virtualScreen } from "./tty";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

async function startChat(options: HarnessOptions, args: string[] = []) {
  const tty = fakeTty(100);
  const h = makeHarness(sb, { ...options, stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const handlers = new Set<(signal?: NodeJS.Signals) => void>();
  h.deps.interrupts = (handler) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  };
  const done = runCli(["chat", ...args], h.deps);
  const seen = (text: string) => waitFor(() => tty.text().includes(text), text, 3000).catch((e) => {
    throw new Error(`${e.message}\n${JSON.stringify(tty.text().slice(-1500))}\nstderr: ${h.err.text()}`);
  });
  /** The composer is open again after `marker` appeared. */
  const idle = (marker: string) =>
    waitFor(() => tty.text().includes(marker) && tty.text().indexOf("Ask anything", tty.text().indexOf(marker)) >= 0, `the composer after ${marker}`);
  const type = (text: string) => void tty.stdin.write(text);
  const signal = (name: NodeJS.Signals) => [...handlers].forEach((handler) => handler(name));
  return { tty, h, done, seen, idle, type, signal };
}

/** A fake memory whose start waits until the test lets it go. */
function slowMemory(): { memory: FakeMemory; release: () => void } {
  const memory = fakeMemory();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const start = memory.provider.start.bind(memory.provider);
  memory.provider.start = async (ctx) => {
    await gate;
    return start(ctx);
  };
  return { memory, release };
}

/** A turn that answers only when the test says so. */
function heldTurn(events = textReply("held reply")): { turn: Turn; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return {
    release,
    turn: async function* () {
      await gate;
      yield* events;
    },
  };
}

const userTexts = (request: LlmRequest): string[] =>
  request.messages.filter((m) => m.role === "user").flatMap((m) => m.content.map((c) => (c.type === "text" ? c.text : "")));

describe("composer first", () => {
  test("the composer is open while memory connects; the first line waits and then has the whole session", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const { memory, release } = slowMemory();
    const chat = await startChat({ memory, turns: [textReply("hello back")] });
    await chat.seen("Ask anything");
    expect(chat.tty.text()).toContain("connecting memory (fake)");
    expect(chat.tty.text()).not.toContain("sess0001");
    chat.type("\r"); // an empty line does nothing
    chat.type("hello\r");
    await chat.seen("Waiting for the session");
    expect(chat.h.llm.calls).toBe(0);
    release();
    await chat.idle("hello back");
    expect(chat.tty.text()).toContain("session sess0001");
    const request = chat.h.llm.requests[0]!;
    expect(request.system).toContain("FAKE-MEMORY-GUIDANCE");
    expect(request.tools.map((t) => t.name)).toContain("fake_note");
    expect(userTexts(request)).toContain("hello");
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
    expect(memory.calls.stops).toBe(1);
  });

  test("Ctrl+C while a line waits keeps it in the composer; SIGTERM then exits 143", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const { memory, release } = slowMemory();
    const chat = await startChat({ memory, turns: [] });
    await chat.seen("Ask anything");
    chat.type("keep me\r");
    await chat.seen("Waiting for the session");
    // Unchanged rows are not written again, so look at what is on screen.
    const onScreen = () => {
      const screen = virtualScreen(chat.tty.stdout.columns, chat.tty.stdout.rows);
      screen.write(chat.tty.text());
      return screen.lines();
    };
    expect(onScreen().join("\n")).toContain("Waiting for the session");
    chat.type("\x03");
    await waitFor(() => !onScreen().join("\n").includes("Waiting for the session"), "the notice row to go");
    expect(onScreen()).toContain("❯ keep me");
    chat.signal("SIGTERM");
    release();
    expect(await chat.done).toBe(143);
    expect(chat.h.llm.calls).toBe(0);
    expect(chat.tty.stdin.isRaw).toBe(false);
  });

  test("/exit does not wait for the session", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const { memory, release } = slowMemory();
    const chat = await startChat({ memory, turns: [] });
    await chat.seen("Ask anything");
    chat.type("/exit\r");
    release();
    expect(await chat.done).toBe(0);
    await waitFor(() => memory.calls.stops === 1, "the session to close");
  });

  test("a failed start restores the terminal, prints the error and exits non-zero", async () => {
    const chat = await startChat({ turns: [], env: { FAKE_API_KEY: undefined } });
    expect(await chat.done).not.toBe(0);
    expect(chat.h.err.text()).toContain("FAKE_API_KEY");
    expect(chat.tty.stdin.isRaw).toBe(false);
  });

  test("a warning raised during the start is drawn above the composer", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const memory = fakeMemory({ failStart: true });
    const chat = await startChat({ memory, turns: [] });
    await chat.seen("memory server would not start");
    expect(chat.h.err.text()).toBe("");
    // The frame is drawn again after the warning.
    expect(chat.tty.text().lastIndexOf("Ask anything")).toBeGreaterThan(chat.tty.text().indexOf("memory server would not start"));
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
  });
});

describe("typing while a turn runs", () => {
  test("a pasted block is one steer message", async () => {
    const held = heldTurn();
    const chat = await startChat({ turns: [held.turn, textReply("steered")] });
    await chat.seen("Ask anything");
    chat.type("go\r");
    await waitFor(() => chat.h.llm.calls === 1, "the model call");
    chat.type("\x1b[200~first line\r\nsecond line\nlast\x1b[201~");
    chat.type("\r");
    await chat.seen("(steer queued)");
    held.release();
    await waitFor(() => chat.h.llm.calls === 2, "the steered call");
    expect(userTexts(chat.h.llm.requests[1]!)).toContain("first line\nsecond line\nlast");
    expect(chat.tty.text().split("(steer queued)")).toHaveLength(2);
    await chat.idle("steered");
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
  });

  test("text that was not submitted opens the next composer", async () => {
    const held = heldTurn();
    const chat = await startChat({ turns: [held.turn, textReply("got it")] });
    await chat.seen("Ask anything");
    chat.type("go\r");
    await waitFor(() => chat.h.llm.calls === 1, "the model call");
    chat.type("half typed");
    await chat.seen("half typed");
    // The spinner redraws its row; the typed text has to stay on it.
    await waitFor(() => /Thinking… [^\r]*half typed/.test(chat.tty.text().split("\r").at(-1)!), "the text next to the spinner");
    chat.tty.clear();
    held.release();
    await waitFor(() => chat.tty.text().includes("❯\x1b[0m half typed"), "the draft in the composer");
    chat.type(" now\r");
    await waitFor(() => chat.h.llm.calls === 2, "the next call");
    expect(userTexts(chat.h.llm.requests[1]!)).toContain("half typed now");
    await chat.idle("got it");
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
  });
});

const write = (id: string, path: string, content: string) => ({ id, name: "write", args: { path, content } });

describe("slash commands typed while a turn runs (BUG-57)", () => {
  const write = toolCallTurn([{ id: "w1", name: "write", args: { path: "mid.txt", content: "x" } }]);
  const sent = (requests: LlmRequest[]) => JSON.stringify(requests.map((r) => r.messages));

  /** Types `line` while the first model call is held, then lets that call ask for a write. */
  async function midTurn(line: string, answer: string, events = write) {
    const held = heldTurn(events);
    const chat = await startChat({ turns: [held.turn, textReply("turn over")] });
    await chat.seen("Ask anything");
    chat.type("go\r");
    await waitFor(() => chat.h.llm.calls === 1, "the model call");
    chat.type(`${line}\r`);
    await chat.seen(answer);
    return { chat, release: held.release };
  }
  async function finish(chat: Awaited<ReturnType<typeof startChat>>) {
    await chat.idle("turn over");
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
  }

  test("/plan on takes effect in the running turn and is not sent to the model", async () => {
    const { chat, release } = await midTurn("/plan on", "Plan mode enabled");
    release();
    await finish(chat);
    expect(existsSync(join(sb.cwd, "mid.txt"))).toBe(false);
    expect(sent(chat.h.llm.requests)).not.toContain("/plan on");
    expect(chat.tty.text()).not.toContain("(steer queued)");
  });

  test("/perm auto-edit takes effect in the running turn and is not sent to the model", async () => {
    const { chat, release } = await midTurn("/perm auto-edit", "Permission mode set to auto-edit");
    release();
    await finish(chat); // "ask" mode would have stopped at a permission question
    expect(existsSync(join(sb.cwd, "mid.txt"))).toBe(true);
    expect(sent(chat.h.llm.requests)).not.toContain("/perm");
  });

  test("/perm without a mode lists the modes instead of opening the picker", async () => {
    const { chat, release } = await midTurn("/perm", "Set with: /perm");
    chat.type("/plan on\r"); // the steer input still reads lines
    await chat.seen("Plan mode enabled");
    release();
    await finish(chat);
    expect(sent(chat.h.llm.requests)).not.toContain("/perm");
  });

  test("other commands are refused with a message; /queue without text shows its usage", async () => {
    const { chat, release } = await midTurn("/compact keep it", "/compact is available after the current turn");
    chat.type("/permission strict\r");
    await chat.seen("Unknown command /permission");
    chat.type("/queue\r");
    await chat.seen("Usage: /queue <message>");
    chat.type("/plan on\r");
    await chat.seen("Plan mode enabled");
    release();
    await finish(chat);
    const all = sent(chat.h.llm.requests);
    for (const line of ["/compact", "/permission", "/queue"]) expect(all).not.toContain(line);
    expect(chat.h.llm.calls).toBe(2);
  });

  test("/queue, /help and /dequeue work mid-turn", async () => {
    const { chat, release } = await midTurn("/queue say more", "(follow-up queued)", textReply("turn over"));
    chat.type("/help\r");
    await chat.seen("Show this help");
    chat.type("/dequeue\r");
    await chat.seen("Cleared 1 queued follow-up(s).");
    release();
    await finish(chat);
    expect(chat.h.llm.calls).toBe(1);
    expect(sent(chat.h.llm.requests)).not.toContain("say more");
  });

  test("a line that starts with a real path is still steering text", async () => {
    // On Windows `/name` is a folder of the current drive, and which ones there are depends on the machine.
    const name = process.platform === "win32" ? readdirSync("/").find((n) => /^[a-z]+$/i.test(n)) : "tmp";
    const { chat, release } = await midTurn(`/${name} is nearly full`, "(steer queued)", textReply("noted"));
    release();
    await waitFor(() => chat.h.llm.calls === 2, "the next call");
    expect(userTexts(chat.h.llm.requests[1]!)).toContain(`/${name} is nearly full`);
    await finish(chat);
  });
});

describe("/diff and the change line", () => {
  test("/diff shows the last prompt's changes, /diff all every prompt's; secrets never show", async () => {
    await Bun.write(join(sb.cwd, "kept.txt"), "before\n");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([write("w1", "one.txt", "from prompt one\n")]),
        textReply("done"),
        toolCallTurn([write("w2", "two.txt", "from prompt \x1b]0;title\x07two\n")]),
        textReply("done"),
      ],
      stdin: scriptedStdin(["/diff", "first", "second", "/diff", "/diff all", "/diff nope", "/exit"]),
    });
    await Bun.write(join(sb.cwd, ".env"), "TOKEN=top-secret-value\n");
    await Bun.write(join(sb.cwd, "prod.secret"), "another-secret-value\n");
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("No checkpoints yet");
    expect(out).toContain("1 file changed, +1 -0 (since the last prompt started)");
    const last = out.slice(out.indexOf("since the last prompt started"), out.indexOf("since the first checkpoint"));
    expect(last).toContain("+from prompt two");
    expect(last).not.toContain("prompt one");
    expect(out).toContain("2 files changed, +2 -0 (since the first checkpoint of this session)");
    const all = out.slice(out.indexOf("since the first checkpoint"));
    expect(all).toContain("+from prompt one");
    expect(all).toContain("Usage: /diff [all]");
    expect(out).not.toContain("secret-value");
    expect(out).not.toContain("\x1b");
    // Piped output gets no change line.
    expect(out).not.toContain("/diff to see them");
  });

  test("a long diff is cut and names what is missing", async () => {
    const body = Array.from({ length: 600 }, (_, i) => `line ${i}`).join("\n");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([write("w1", "big.txt", body), write("w2", "zz-later.txt", "x\n")]), textReply("done")],
      stdin: scriptedStdin(["write", "/diff", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Diff cut after 400 lines. Not shown in full (2 files): big.txt, zz-later.txt.");
  });

  test("a turn that changed files prints one line; a turn that changed nothing prints none", async () => {
    const chat = await startChat(
      { turns: [toolCallTurn([write("w1", "made.txt", "a\nb\n")]), textReply("wrote it"), textReply("just talk")] },
      ["--allow", "write"],
    );
    await chat.seen("Ask anything");
    chat.type("write\r");
    await chat.seen("1 file changed, +2 -0 (/diff to see them)");
    chat.type("talk\r");
    await chat.idle("just talk");
    chat.type("/exit\r");
    expect(await chat.done).toBe(0);
    expect(chat.tty.text().split("/diff to see them")).toHaveLength(2);
  });
});

describe("/handoff", () => {
  const oldLog = () => readFile(sessionLogPath(sessionFolder(sb)), "utf8");

  test("continues in a new session that starts with the brief and records its parent", async () => {
    let before = "";
    const h = makeHarness(sb, {
      turns: [
        textReply("first answer"),
        async function* () {
          before = await oldLog();
          yield* textReply("THE-BRIEF: parser half done");
        },
        textReply("continuing"),
      ],
      stdin: scriptedStdin(["start the parser", "/handoff the parser", "go on", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(userTexts(h.llm.requests[1]!).join("")).toContain("keep this in particular: the parser");
    expect(userTexts(h.llm.requests[1]!).join("")).toContain("start the parser");
    const next = userTexts(h.llm.requests[2]!);
    expect(next.join("")).toContain("THE-BRIEF: parser half done");
    expect(next.join("")).not.toContain("first answer");
    expect(next).toContain("go on");
    expect(h.out.text()).toContain("Continuing in session sess0002; sess0001 is unchanged (/resume sess0001).");
    expect(h.out.text()).toMatch(/Brief: \d+ characters \(~\d+ tokens\)/);
    expect(await oldLog()).toBe(before);
    const root = join(sessionDir(sb.home, sb.cwd, "x", 0), "..");
    const folder = (await readdir(root)).find((name) => name.includes("sess0002"))!;
    const log = await readFile(sessionLogPath(join(root, folder)), "utf8");
    expect(JSON.parse(log.split("\n")[0]!).parentId).toBe("sess0001");
  });

  test("the handed-off session is sent the project instructions with its first prompt (BUG-47)", async () => {
    await Bun.write(join(sb.cwd, "AGENTS.md"), "HANDOFF-RULE-MARKER\n");
    const h = makeHarness(sb, {
      turns: [textReply("first answer"), textReply("THE-BRIEF"), textReply("continuing")],
      stdin: scriptedStdin(["start", "/handoff", "go on", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const next = userTexts(h.llm.requests[2]!);
    expect(next.join("").split("HANDOFF-RULE-MARKER")).toHaveLength(2);
    expect(next.some((t) => t.startsWith("<environment>"))).toBe(true);
  });

  test("its cost is in the spend ledger, and a reached cap refuses it and /compact", async () => {
    const extra = `[limits]\nmax_cost_usd_per_day = 1.5\n[pricing."fake-model"]\ninput = 1\noutput = 2`;
    await writeTestConfig(sb, { extra, contextWindow: 10_000_000 });
    const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const h = makeHarness(sb, {
      turns: [textReply("one", { usage }), textReply("THE-BRIEF", { usage })],
      stdin: scriptedStdin(["hi", "/handoff", "go on", "/handoff", "/compact", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(2);
    const spent = await readSpend(sb.home, 0);
    expect(spent.map((s) => [s.surface, s.session, s.cost])).toEqual([
      ["chat", "sess0001", 1],
      ["chat", "sess0001", 1],
    ]);
    expect(h.out.text().split("Daily spend cap reached: $2.00 used of $1.50")).toHaveLength(3);
    expect(h.out.text() + h.err.text()).not.toContain("The request failed: Daily");
  });

  test("stays when the summarizer is off or fails", async () => {
    await writeTestConfig(sb, { extra: "[compaction]\nllm = false" });
    const off = makeHarness(sb, { turns: [textReply("a")], stdin: scriptedStdin(["hi", "/handoff", "/exit"]) });
    expect(await runCli(["chat"], off.deps)).toBe(0);
    expect(off.out.text()).toContain("No handoff: the summarizer is off");
    expect(off.llm.calls).toBe(1);

    await writeTestConfig(sb);
    const failing = makeHarness(sb, {
      turns: [textReply("a"), [{ type: "error", error: "boom" }], textReply("still here")],
      stdin: scriptedStdin(["hi", "/handoff", "again", "/exit"]),
    });
    expect(await runCli(["chat"], failing.deps)).toBe(0);
    expect(failing.out.text()).toContain("No handoff: the summarizer failed. You are still in session");
    expect(userTexts(failing.llm.requests[2]!)).toContain("hi");
  });
});

describe("one slash pipeline", () => {
  test("a host without checkpoints has no /undo, /checkpoints or /diff", async () => {
    const h = makeHarness(sb, { turns: [] });
    const host = await createSessionHost({
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: { notice: () => {} },
      features: { checkpoints: false, review: false, steering: false },
    });
    // Every front end shares the other host commands; the checkpoint ones are missing.
    const names = host.commands.names();
    expect(names).toEqual(expect.arrayContaining(["compact", "context", "effort", "mode", "model", "plan"]));
    for (const name of ["undo", "checkpoints", "diff", "rewind"]) expect(names).not.toContain(name);
    expect(await host.dispatchLine("/plan on")).toEqual({ kind: "output", output: expect.stringContaining("enabled") });
    expect(await host.dispatchLine("/diff")).toEqual({ kind: "unknown", slash: { name: "diff", raw: "diff", args: "" } });
    expect(await host.dispatchLine("/etc/hosts is odd")).toEqual({ kind: "unknown" });
    await host.close();
  });

  test("Telegram /compact passes what to keep", async () => {
    const lines: string[] = [];
    const sent: string[] = [];
    const bot = createTelegramHandler({
      api: {
        request: async (_method, payload) => {
          const { text } = payload as { text?: string };
          if (typeof text === "string") sent.push(text);
          return { message_id: 1 };
        },
      },
      allowedChatIds: [1],
      listingCwd: sb.cwd,
      home: sb.home,
      maxTurns: 5,
      openSessionFor: async () => ({
        sessionId: "s",
        agent: { messages: [], prompt: async () => ({ stopReason: "end_turn" as const }), abort() {}, subscribe: () => () => {} },
        dispatchLine: async (line) => {
          lines.push(line);
          return { kind: "output", output: "Conversation compacted." };
        },
        close: async () => {},
      }),
    });
    const say = (text: string) => bot.handle({ message: { chat: { id: 1 }, text } });
    await say("/compact too early");
    expect(sent.at(-1)).toBe("No active session to compact.");
    await say("/plan");
    await say("/compact keep the schema");
    expect(lines).toEqual(["/plan", "/compact keep the schema"]);
    expect(sent.at(-1)).toBe("Conversation compacted.");
    await bot.close();
  });
});
