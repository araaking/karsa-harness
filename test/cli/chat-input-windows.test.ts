// `karsa chat` on a console that goes deaf once its input is paused (the Windows report: after a
// permission question nothing could be typed). The chat must take the terminal once and keep it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { runCli } from "../../src/cli";
import { interactiveSelect, pickerClock } from "../../src/cli/ui/prompt-ui";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type HarnessOptions, type Sandbox } from "./helpers";
import { windowsTty } from "./tty";

let sb: Sandbox;
const realNow = pickerClock.now;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  // A menu ignores keys typed just after it is drawn: every look at the clock is a second later.
  let clock = 0;
  pickerClock.now = () => (clock += 1000);
});
afterEach(async () => {
  pickerClock.now = realNow;
  await sb.cleanup();
});

/** `karsa chat` on the deaf console. `seen` looks after `from`, a length of the output so far. */
function startChat(options: HarnessOptions = {}) {
  const tty = windowsTty(100);
  const h = makeHarness(sb, { ...options, stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const done = runCli(["chat"], h.deps);
  const seen = (text: string, from = 0) =>
    waitFor(() => tty.text().indexOf(text, from) >= 0, text, 3000).catch((e) => {
      throw new Error(`${(e as Error).message}\n${JSON.stringify(tty.text().slice(-600))}\nstderr: ${h.err.text()}`);
    });
  const mark = () => tty.text().length;
  const type = (keys: string) => void tty.stdin.write(keys);
  /** The composer drawn after `after` appeared. */
  const composerAfter = async (after: string, from = 0) => {
    await seen(after, from);
    await seen("Ask anything", tty.text().indexOf(after, from));
  };
  /** The session is open: the composer's meta line names it. */
  const ready = () => seen("sess0001");
  const exit = async () => {
    type("/exit\r");
    expect(await done).toBe(0);
  };
  return { tty, h, done, seen, mark, type, composerAfter, ready, exit };
}

type Chat = ReturnType<typeof startChat>;

/** The number a menu shows before `label` (colour codes sit between them). */
const menuNumber = (c: Chat, label: string, from = 0): string =>
  new RegExp(`(\\d)\\. ${label}`).exec(c.tty.text().slice(from).replace(/\x1b\[[0-9;]*m/g, ""))![1]!;

/** Picks "Allow all bash commands for this session" in the open permission question. */
async function allowBashForSession(c: Chat, from = 0): Promise<void> {
  await c.seen("Allow all bash commands for this session", from);
  c.type(menuNumber(c, "Allow all bash commands", from));
  c.type("\r");
}

const bash = (id: string, command: string) => toolCallTurn([{ id, name: "bash", args: { command } }]);
const lastRequest = (c: Chat) => JSON.stringify(c.h.llm.requests.at(-1));

describe("karsa chat keeps the keyboard", () => {
  test("after a permission question answered for the session, the next composer still takes keys", async () => {
    const c = startChat({
      turns: [bash("b1", "touch one.txt"), bash("b2", "touch two.txt"), textReply("TURN-DONE"), textReply("SECOND-ANSWER")],
    });
    await c.ready();
    c.type("pull please\r");
    await allowBashForSession(c);
    await c.composerAfter("TURN-DONE");
    expect(existsSync(join(sb.cwd, "one.txt"))).toBe(true);
    expect(existsSync(join(sb.cwd, "two.txt"))).toBe(true);
    c.type("still alive\r");
    await c.composerAfter("SECOND-ANSWER");
    expect(lastRequest(c)).toContain("still alive");
    await c.exit();
  });

  test("a line typed for a reject note, then the composer again", async () => {
    const c = startChat({ turns: [bash("b1", "touch no.txt"), textReply("TURN-DONE"), textReply("SECOND-ANSWER")] });
    await c.ready();
    c.type("go\r");
    await c.seen("Reject with a note");
    c.type(menuNumber(c, "Reject with a note"));
    c.type("\r");
    await c.seen("Reject note");
    c.type("use another name\r");
    await c.composerAfter("TURN-DONE");
    expect(lastRequest(c)).toContain("use another name");
    c.type("next\r");
    await c.composerAfter("SECOND-ANSWER");
    await c.exit();
  });

  test("composer, then a picker, then the composer again", async () => {
    const c = startChat({ turns: [textReply("ANSWERED")] });
    await c.ready();
    c.type("/perm\r");
    await c.seen("Permission mode");
    c.type("\r");
    await c.composerAfter("Permission mode set to");
    c.type("hello\r");
    await c.composerAfter("ANSWERED");
    await c.exit();
  });

  test("the /model picker, then typing", async () => {
    const c = startChat({ listModels: async () => ["alpha-1", "beta-2", "gamma-3"], turns: [textReply("ANSWERED")] });
    await c.ready();
    c.type("/model\r");
    await c.seen("Switch model");
    await c.seen("alpha-1");
    c.type("gam");
    await c.seen("Filter:");
    c.type("\r");
    await c.composerAfter("Switched to gamma-3");
    c.type("hi\r");
    await c.composerAfter("ANSWERED");
    expect(c.h.llm.requests[0]!.model).toBe("gamma-3");
    await c.exit();
  });

  test("the folder trust question at the start, then typing", async () => {
    await writeFile(join(sb.cwd, "AGENTS.md"), "# rules\n");
    const c = startChat({ env: { KARSA_TRUST_PROJECT: "" }, turns: [textReply("ANSWERED")] });
    await c.seen("Folder access");
    c.type("\r"); // the default: continue without trusting
    await c.ready();
    c.type("hello\r");
    await c.composerAfter("ANSWERED");
    await c.exit();
  });

  test("Ctrl+C closes a picker and typing goes on; at a permission question it stops the turn", async () => {
    const c = startChat({ turns: [bash("b1", "touch no.txt"), textReply("ANSWERED")] });
    await c.ready();
    c.type("/perm\r");
    await c.seen("Permission mode");
    c.type("\x03");
    await c.composerAfter("Permission mode unchanged");
    c.type("go\r");
    await c.seen("Permission needed");
    const at = c.mark();
    c.type("\x03");
    await c.seen("Ask anything", at);
    expect(existsSync(join(sb.cwd, "no.txt"))).toBe(false);
    c.type("again\r");
    await c.composerAfter("ANSWERED", at);
    await c.exit();
  });

  test.skipIf(process.platform === "win32")("Ctrl+C while nothing reads keys still cancels the running command", async () => {
    // A `git` that holds `/diff` until it is released, so that no prompt or picker is open.
    const dir = join(sb.root, "slow-git");
    await mkdir(dir);
    await writeFile(
      join(dir, "git"),
      `#!/bin/sh
case "$*" in
  *--numstat*) : > "${dir}/waiting"; while [ -d "${dir}" ] && [ ! -f "${dir}/release" ]; do sleep 0.05; done ;;
esac
exec "${Bun.which("git")}" "$@"
`,
      { mode: 0o755 },
    );
    const c = startChat({ env: { PATH: `${dir}${delimiter}${process.env.PATH}` }, turns: [textReply("first-reply")] });
    await c.ready();
    c.type("hello\r");
    await c.composerAfter("first-reply");
    c.type("/diff\r");
    await waitFor(() => existsSync(join(dir, "waiting")), "git diff", 5000);
    c.type("\x03");
    await c.composerAfter("/diff cancelled.");
    await writeFile(join(dir, "release"), "");
    await c.exit();
  }, 20_000);

  test("the terminal is taken once and given back only when the chat ends", async () => {
    const c = startChat({
      turns: [bash("b1", "touch one.txt"), textReply("TURN-DONE")],
    });
    await c.ready();
    const taken = { raw: [...c.tty.calls.raw], pause: c.tty.calls.pause, resume: c.tty.calls.resume };
    expect(taken.raw).toEqual([true]);
    expect(taken.pause).toBe(0);
    c.type("go\r");
    await allowBashForSession(c);
    await c.composerAfter("TURN-DONE");
    const at = c.mark();
    c.type("/perm\r");
    await c.seen("Permission mode", at);
    c.type("\x1b");
    await c.composerAfter("Permission mode unchanged", at);
    // Nothing between the composer, the steering line and the pickers touched the terminal itself.
    expect(c.tty.calls).toEqual(taken);
    expect(c.tty.stdin.listenerCount("data")).toBe(1);
    expect(c.tty.stdin.isRaw).toBe(true);
    await c.exit();
    expect(c.tty.calls.raw).toEqual([true, false]);
    expect(c.tty.calls.pause).toBe(1);
    expect(c.tty.stdin.isRaw).toBe(false);
    expect(c.tty.stdin.listenerCount("data")).toBe(0);
    expect(c.tty.stdin.isPaused()).toBe(true);
  });
});

describe("KARSA_DEBUG_INPUT", () => {
  const logPath = () => join(sb.home, "logs", "input-debug.log");

  test("logs who reads the terminal and how much arrives, never what was typed", async () => {
    const c = startChat({ env: { KARSA_DEBUG_INPUT: "1" }, turns: [bash("b1", "touch one.txt"), textReply("TURN-DONE")] });
    await c.ready();
    c.type("zebrawords\r");
    await allowBashForSession(c);
    await c.composerAfter("TURN-DONE");
    await c.exit();
    const log = await readFile(logPath(), "utf8");
    for (const part of ["raw on", "acquire composer", "release composer", "acquire steering", "acquire picker", "bytes=11 owner=composer", "raw off"]) {
      expect(log).toContain(part);
    }
    expect(log).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z /);
    expect(log).not.toContain("zebra");
    expect(log).not.toContain("/exit");
  });

  test("writes nothing without the variable", async () => {
    const c = startChat();
    await c.ready();
    await c.exit();
    expect(existsSync(logPath())).toBe(false);
  });
});

describe("interactiveSelect without the chat", () => {
  test("still takes the terminal for itself and gives it back", async () => {
    const tty = windowsTty();
    const picked = interactiveSelect(tty.stdin, tty.stdout, "Pick", [{ value: "a", label: "A" }], 0, false);
    tty.stdin.write("\r");
    expect(await picked).toBe("a");
    expect(tty.calls.raw).toEqual([true, false]);
    expect(tty.calls.pause).toBe(1);
    expect(tty.stdin.listenerCount("data")).toBe(0);
  });
});
