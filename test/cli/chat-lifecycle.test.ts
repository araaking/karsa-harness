import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { pickerClock } from "../../src/cli/ui/prompt-ui";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import { fakeMemory, makeHarness, makeSandbox, scriptedStdin, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";

let sb: Sandbox;
const realNow = pickerClock.now;
let clock = 0;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  pickerClock.now = () => (clock += 1000);
});
afterEach(async () => {
  pickerClock.now = realNow;
  await sb.cleanup();
});

/** `karsa chat` on a fake raw terminal, with signals the test can send. */
async function startChat(turns: Parameters<typeof makeHarness>[1] & object) {
  const tty = fakeTty(100);
  const h = makeHarness(sb, { ...turns, stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const handlers = new Set<(signal?: NodeJS.Signals) => void>();
  h.deps.interrupts = (handler) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  };
  const done = runCli(["chat"], h.deps);
  const seen = (text: string) => waitFor(() => tty.text().includes(text), text);
  const signal = (name: NodeJS.Signals) => [...handlers].forEach((handler) => handler(name));
  return { tty, h, done, seen, signal, handlers };
}

describe("karsa chat: stop signals", () => {
  for (const [name, code] of [
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    test(`${name} at the idle composer closes the session and restores the terminal`, async () => {
      await writeTestConfig(sb, { memory: "fake" });
      const memory = fakeMemory();
      const chat = await startChat({ memory, turns: [] });
      await chat.seen("Ask anything");
      chat.signal(name);
      expect(await chat.done).toBe(code);
      expect(memory.calls.stops).toBe(1);
      expect(chat.tty.stdin.isRaw).toBe(false);
      expect(chat.tty.text()).toContain("\x1b[?2004l");
      expect(chat.handlers.size).toBe(0);
    });

    test(`${name} with a permission prompt open closes it and the session`, async () => {
      await writeTestConfig(sb, { memory: "fake" });
      const memory = fakeMemory();
      const write = { id: "w1", name: "write", args: { path: "no.txt", content: "x" } };
      const chat = await startChat({ memory, turns: [toolCallTurn([write])] });
      await chat.seen("Ask anything");
      chat.tty.stdin.write("write it\r");
      await chat.seen("Permission needed");
      chat.signal(name);
      expect(await chat.done).toBe(code);
      expect(memory.calls.stops).toBe(1);
      expect(chat.tty.stdin.isRaw).toBe(false);
      expect(chat.tty.text().lastIndexOf("\x1b[?25h")).toBeGreaterThan(chat.tty.text().lastIndexOf("\x1b[?25l"));
      expect(await Bun.file(join(sb.cwd, "no.txt")).exists()).toBe(false);
    });
  }

  test("input that ends at a permission prompt denies it and leaves", async () => {
    const write = { id: "w1", name: "write", args: { path: "no.txt", content: "x" } };
    const chat = await startChat({ turns: [toolCallTurn([write])] });
    await chat.seen("Ask anything");
    chat.tty.stdin.write("write it\r");
    await chat.seen("Permission needed");
    chat.tty.stdin.end();
    expect(await chat.done).toBe(0);
    expect(await Bun.file(join(sb.cwd, "no.txt")).exists()).toBe(false);
  });

  test("SIGTERM during a turn aborts it and leaves", async () => {
    const chat = await startChat({ turns: [waitUntilAborted()] });
    await chat.seen("Ask anything");
    chat.tty.stdin.write("think\r");
    await waitFor(() => chat.h.llm.calls === 1, "the model call");
    chat.signal("SIGTERM");
    expect(await chat.done).toBe(143);
  });
});

describe("karsa chat: commands", () => {
  test("/queue while idle is an ordinary turn, finished before the next composer opens", async () => {
    const chat = await startChat({ turns: [textReply("queued-reply")] });
    await chat.seen("Ask anything");
    chat.tty.clear();
    chat.tty.stdin.write("/queue say hi\r");
    await chat.seen("queued-reply");
    await chat.seen("Ask anything"); // the next composer
    const text = chat.tty.text();
    expect(text.indexOf("queued-reply")).toBeLessThan(text.indexOf("Ask anything"));
    expect(text).not.toContain("follow-up queued");
    chat.tty.stdin.write("/exit\r");
    expect(await chat.done).toBe(0);
  });

  test("/compact <what to keep> puts the focus into the summary request", async () => {
    await writeTestConfig(sb, { extra: "[compaction]\nkeep_recent = 4" });
    const long = () => textReply("word ".repeat(400));
    const h = makeHarness(sb, {
      turns: [long(), long(), long(), long(), textReply("summary")],
      stdin: scriptedStdin(["a", "b", "c", "d", "/compact the database schema", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Conversation compacted.");
    expect(JSON.stringify(h.llm.requests[4])).toContain("the database schema");
  });
});
