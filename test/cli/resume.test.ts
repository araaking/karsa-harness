import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { sessionsRoot } from "../../src/config";
import { INTERRUPTED_TEXT } from "../../src/core";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { fakeMemory, makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const sessionNames = async () => (await readdir(sessionsRoot(sb.home, sb.cwd))).sort();
const logOf = async (name: string) => readFile(join(sessionsRoot(sb.home, sb.cwd), name, "session.jsonl"), "utf8");
const lines = (text: string) => text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));

/** First session: one prompt ("one" -> "first answer"), then exit. Returns the folder name. */
async function firstSession(): Promise<string> {
  const h = makeHarness(sb, { turns: [textReply("first answer")], stdin: scriptedStdin(["one", "/exit"]) });
  expect(await runCli(["chat"], h.deps)).toBe(0);
  const names = await sessionNames();
  expect(names).toHaveLength(1);
  return names[0]!;
}

describe("karsa chat --resume with a corrupt line in the middle (BUG-14)", () => {
  test("the session still opens, the damage is reported, and nothing is deleted", async () => {
    const name = await firstSession();
    const path = join(sessionsRoot(sb.home, sb.cwd), name, "session.jsonl");
    const original = await readFile(path, "utf8");
    const ls = original.split("\n").filter((l) => l !== "");
    ls.splice(2, 0, "{corrupt middle line"); // header, first entry, CORRUPT, rest
    await writeFile(path, ls.join("\n") + "\n", "utf8");

    const h = makeHarness(sb, { turns: [textReply("second answer")], stdin: scriptedStdin(["two", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h.deps)).toBe(0);
    expect(h.err.text()).toContain("skipped");
    expect(h.err.text()).toContain("line 3");
    expect(h.out.text()).toContain("second answer");
    expect(h.llm.requests[0]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    // The corrupt line is still in the file (only new entries were appended).
    const after = await readFile(path, "utf8");
    expect(after.startsWith(ls.join("\n") + "\n")).toBe(true);
  });
});

describe("karsa chat --resume", () => {
  test("continues the same session: history is sent, the same log grows, one header, seq goes on, no new folder", async () => {
    const name = await firstSession();
    const before = lines(await logOf(name));
    const lastSeq = before[before.length - 1].seq as number;

    const h = makeHarness(sb, { turns: [textReply("second answer")], stdin: scriptedStdin(["two", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h.deps)).toBe(0);

    expect(h.out.text()).toContain("Resumed session sess0001 (2 messages).");
    expect(h.out.text()).toContain("second answer");
    // The model got the old conversation plus the new prompt.
    const sent = h.llm.requests[0]!.messages;
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(sent[1])).toContain("first answer");
    // The context blocks of the first message are not injected a second time (the second
    // content block is only the ephemeral per-turn status line on the outgoing copy).
    const lastUser = sent[2]!;
    expect(lastUser.role === "user" && lastUser.content[0]).toEqual({ type: "text", text: "two" });
    expect(JSON.stringify(lastUser)).not.toContain("<environment>");

    expect(await sessionNames()).toEqual([name]);
    const after = lines(await logOf(name));
    expect(after.filter((e) => e.type === "session")).toHaveLength(1);
    const seqs = after.slice(1).map((e) => e.seq as number);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    expect(after.slice(before.length)[0].seq).toBe(lastSeq + 1);
    expect(after.filter((e) => e.type === "user/message").map((e) => e.data.text)).toEqual(["one", "two"]);
    // The old part of the log is byte for byte what it was.
    expect((await logOf(name)).startsWith(before.map((e) => JSON.stringify(e)).join("\n"))).toBe(true);
  });

  test("by session id, too; a third round keeps going", async () => {
    const name = await firstSession();
    const id = name.split("_")[1]!;
    const h = makeHarness(sb, { turns: [textReply("b")], stdin: scriptedStdin(["two", "/exit"]) });
    expect(await runCli(["chat", "--resume", id], h.deps)).toBe(0);
    const h2 = makeHarness(sb, { turns: [textReply("c")], stdin: scriptedStdin(["three", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h2.deps)).toBe(0);
    expect(h2.llm.requests[0]!.messages).toHaveLength(5);
    expect(h2.out.text()).toContain("(4 messages)");
  });

  test("an unknown id and an empty folder are clear errors; no session is created", async () => {
    const none = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], none.deps)).toBe(1);
    expect(none.err.text()).toContain("error: There are no sessions yet.");

    await firstSession();
    const bad = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    expect(await runCli(["chat", "--resume", "zzzz"], bad.deps)).toBe(1);
    expect(bad.err.text()).toContain('No session "zzzz" found');
    expect(await sessionNames()).toHaveLength(1);
    expect(bad.llm.calls).toBe(0);
  });

  test("a log from a newer version is refused, and left alone", async () => {
    const name = await firstSession();
    const path = join(sessionsRoot(sb.home, sb.cwd), name, "session.jsonl");
    const text = (await readFile(path, "utf8")).replace('"version":1', '"version":2');
    await writeFile(path, text);
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("Unsupported session log version");
    expect(await readFile(path, "utf8")).toBe(text);
  });

  test("a torn last line is cut off first, so the next entry is not glued to it", async () => {
    const name = await firstSession();
    const path = join(sessionsRoot(sb.home, sb.cwd), name, "session.jsonl");
    const good = await readFile(path, "utf8");
    await writeFile(path, good + '{"type":"assistant/message","seq":99,"da');
    const h = makeHarness(sb, { turns: [textReply("again")], stdin: scriptedStdin(["two", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h.deps)).toBe(0);
    const text = await readFile(path, "utf8");
    expect(text.startsWith(good)).toBe(true);
    expect(() => lines(text)).not.toThrow(); // every line parses
    expect(lines(text).some((e) => e.seq === 99)).toBe(false);
  });

  test("a log that stops in the middle of a tool call is repaired for the model (INTERRUPTED_TEXT)", async () => {
    const h1 = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "r1", name: "read", args: { path: "a.txt" } }]), textReply("read it")],
      stdin: scriptedStdin(["look", "/exit"]),
    });
    await Bun.write(join(sb.cwd, "a.txt"), "x");
    await runCli(["chat"], h1.deps);
    const name = (await sessionNames())[0]!;
    const path = join(sessionsRoot(sb.home, sb.cwd), name, "session.jsonl");
    // Keep the log up to and including the assistant message that holds the call: a crash before the tool ran.
    const all = (await readFile(path, "utf8")).split("\n").filter((l) => l !== "");
    const cut = all.findIndex((l) => JSON.parse(l).type === "assistant/message") + 1;
    await writeFile(path, all.slice(0, cut).join("\n") + "\n");

    const h = makeHarness(sb, { turns: [textReply("fine")], stdin: scriptedStdin(["continue", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h.deps)).toBe(0);
    const sent = h.llm.requests[0]!.messages;
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    const tool = sent[2]!;
    expect(tool.role === "tool" && tool.isError).toBe(true);
    expect(JSON.stringify(tool)).toContain(INTERRUPTED_TEXT);
  });

  test("resumes with the memory provider started again for the same session id, without a second brief block", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem1 = fakeMemory();
    const h1 = makeHarness(sb, { memory: mem1, turns: [textReply("a")], stdin: scriptedStdin(["one", "/exit"]) });
    await runCli(["chat"], h1.deps);
    const mem2 = fakeMemory();
    const h2 = makeHarness(sb, { memory: mem2, turns: [textReply("b")], stdin: scriptedStdin(["two", "/exit"]) });
    expect(await runCli(["chat", "--resume", "last"], h2.deps)).toBe(0);
    expect(mem2.calls.start[0]).toMatchObject({ sessionId: "sess0001" });
    const first = h2.llm.requests[0]!.messages[0]!;
    expect(first.role === "user" && first.content.map((c) => (c.type === "text" ? c.text : "")).filter((t) => t.includes("<fake-context>"))).toHaveLength(1);
    expect(mem2.calls.stops).toBe(1);
  });

  test("a session of another working folder is found by the global fallback", async () => {
    await firstSession();
    const other = await makeSandbox();
    try {
      const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
      const deps = { ...h.deps, cwd: other.cwd };
      expect(await runCli(["chat", "--resume", "last"], deps)).toBe(0);
      expect(h.out.text()).toContain("Resumed session sess0001");
    } finally {
      await other.cleanup();
    }
  });

  test("--resume needs a value", async () => {
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    expect(await runCli(["chat", "--resume"], h.deps)).toBe(2);
  });
});
