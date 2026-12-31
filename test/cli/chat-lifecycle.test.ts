import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { runCli } from "../../src/cli";
import { createSteerInput } from "../../src/cli/frontends/chat/chat-steer";
import { createChatUi } from "../../src/cli/frontends/chat/chat-ui";
import { pickerClock } from "../../src/cli/ui/prompt-ui";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import { fakeMemory, makeHarness, makeSandbox, scriptedStdin, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { delivered, fakeTty } from "./tty";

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

/** A `git` that stops at the first command holding `on` until it is released. */
async function slowGit(on: string) {
  const dir = join(sb.root, "slow-git");
  await mkdir(dir);
  const script = `#!/bin/sh
case "$*" in
  *"${on}"*) : > "${dir}/waiting"; while [ -d "${dir}" ] && [ ! -f "${dir}/release" ]; do sleep 0.05; done ;;
esac
exec "${Bun.which("git")}" "$@"
`;
  await writeFile(join(dir, "git"), script, { mode: 0o755 });
  return {
    env: { PATH: `${dir}${delimiter}${process.env.PATH}` },
    waiting: () => existsSync(join(dir, "waiting")),
    release: () => writeFile(join(dir, "release"), ""),
  };
}

/** `karsa chat` on a fake raw terminal, with signals the test can send. */
async function startChat(turns: Parameters<typeof makeHarness>[1] & object, args: string[] = []) {
  const tty = fakeTty(100);
  const h = makeHarness(sb, { ...turns, stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const handlers = new Set<(signal?: NodeJS.Signals) => void>();
  h.deps.interrupts = (handler) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  };
  const done = runCli(["chat", ...args], h.deps);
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
      // Closing waits 2 s for the snapshots of the prompts. On Windows they take longer, and a git still running
      // then keeps the project folder from being deleted.
      env: { KARSA_NO_CHECKPOINTS: "1" },
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Conversation compacted.");
    expect(JSON.stringify(h.llm.requests[4])).toContain("the database schema");
  });
});

describe.skipIf(process.platform === "win32")("karsa chat: Ctrl+C during a slash command (BUG-72)", () => {
  /** A chat with one finished prompt, at the next composer. */
  async function afterOnePrompt(env: Record<string, string>) {
    const chat = await startChat({ turns: [textReply("first-reply")], env });
    await chat.seen("Ask anything");
    chat.tty.clear();
    chat.tty.stdin.write("hello\r");
    await waitFor(() => chat.tty.text().split("first-reply")[1]?.includes("Ask anything") === true, "the next composer");
    chat.tty.clear();
    return chat;
  }
  const composerAfter = (chat: Awaited<ReturnType<typeof startChat>>, mark: string) =>
    waitFor(() => chat.tty.text().split(mark)[1]?.includes("Ask anything") === true, `the composer after ${mark}`);

  test("/diff is cancelled and the chat goes on", async () => {
    const git = await slowGit("--numstat");
    const chat = await afterOnePrompt(git.env);
    chat.tty.stdin.write("/diff\r");
    await waitFor(git.waiting, "git diff");
    chat.signal("SIGINT");
    await composerAfter(chat, "/diff cancelled.");
    await git.release();
    chat.tty.stdin.write("/exit\r");
    expect(await chat.done).toBe(0);
  }, 20_000);

  test("/undo is not left half-done, and Ctrl+C does not leave the chat", async () => {
    // Only the restore step of /undo reads a blob from the shadow repo: hold it there.
    const git = await slowGit("cat-file blob");
    await Bun.write(join(sb.cwd, "base.txt"), "before\n");
    const call = (id: string, name: string, args: unknown) => toolCallTurn([{ id, name, args }]);
    const chat = await startChat(
      {
        turns: [
          call("r1", "read", { path: "base.txt" }),
          call("w1", "write", { path: "base.txt", content: "changed by the agent\n" }),
          call("w2", "write", { path: "added.txt", content: "made by the agent\n" }),
          textReply("first-reply"),
        ],
        env: git.env,
      },
      ["--allow", "write"],
    );
    await chat.seen("Ask anything");
    chat.tty.clear();
    chat.tty.stdin.write("hello\r");
    await waitFor(() => chat.tty.text().split("first-reply")[1]?.includes("Ask anything") === true, "the next composer");
    const composerAfter = (mark: string) =>
      waitFor(() => chat.tty.text().split(mark)[1]?.includes("Ask anything") === true, `the composer after ${mark}`);
    chat.tty.clear();
    // The snapshots of the prompt run in the background: wait for them.
    chat.tty.stdin.write("/checkpoints\r");
    await composerAfter("prompt 1");
    chat.tty.clear();
    chat.tty.stdin.write("/undo\r");
    await waitFor(git.waiting, "git cat-file");
    chat.signal("SIGINT");
    await git.release();
    await composerAfter("Undid to checkpoint");
    expect(existsSync(join(sb.cwd, "added.txt"))).toBe(false);
    expect(await Bun.file(join(sb.cwd, "base.txt")).text()).toBe("before\n");
    chat.tty.stdin.write("/exit\r");
    expect(await chat.done).toBe(0);
  }, 20_000);
});

describe("karsa chat: held output (frameMs)", () => {
  test("the exit hook that writes held text is gone when the chat ends", async () => {
    const run = async (id: string) => {
      const tty = fakeTty(100);
      const h = makeHarness(sb, { turns: [], stdin: tty.stdin });
      h.deps.stdout = tty.stdout;
      h.deps.newSessionId = () => id;
      const done = runCli(["chat"], h.deps);
      await waitFor(() => tty.text().includes(id), "the open session");
      tty.stdin.write("/exit\r");
      expect(await done, h.err.text()).toBe(0);
    };
    // The first chat of a process installs hooks that stay (terminal modes).
    await run("sessaaaa");
    const before = process.listenerCount("exit");
    await run("sessbbbb");
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("steering says so before every write it makes", async () => {
    const tty = fakeTty();
    const log: string[] = [];
    const stdout = { isTTY: true, columns: 80, write: () => void log.push("write") };
    const steer = createSteerInput(tty.stdin, stdout, {
      before: () => void log.push("before"),
      line: () => {},
      interrupt: () => {},
    });
    const announced = () => {
      expect(log[0]).toBe("before");
      expect(log).toContain("write");
      log.length = 0;
    };
    steer.start();
    announced();
    tty.stdin.write("a");
    await delivered();
    announced();
    steer.print("a note");
    announced();
    steer.stop();
    announced();
  });

  test("what the chat prints itself comes after held output", () => {
    const h = makeHarness(sb);
    const log: string[] = [];
    h.deps.stdout = { write: (s) => void log.push(s) };
    h.deps.stderr = { write: (s) => void log.push(s) };
    const ui = createChatUi(h.deps, []);
    ui.flushOutput = () => void log.push("held");
    ui.out("a");
    ui.warn("b");
    ui.reader.print("c", h.deps.stdout);
    expect(log).toEqual(["held", "a\n", "held", "warning: b\n", "held", "c\n"]);
  });
});
