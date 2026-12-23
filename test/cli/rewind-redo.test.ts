// `/rewind redo` puts back what the last rewind changed, files and conversation (F2-03 AC4), and never
// overwrites what was changed since. Real git, temp folders only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost, type SessionHost } from "../../src/cli/session/session-host";
import type { LlmRequest } from "../../src/llm/types";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Harness, type Sandbox } from "./helpers";

let sb: Sandbox;
let h: Harness;
let host: SessionHost;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await host?.close();
  await sb.cleanup();
});

let calls = 0;
const write = (path: string, content: string) => toolCallTurn([{ id: `w${++calls}`, name: "write", args: { path, content } }]);
const bash = (command: string) => toolCallTurn([{ id: `b${++calls}`, name: "bash", args: { command } }]);
const at = (name: string) => join(sb.cwd, name);
const has = (name: string) => existsSync(at(name));
const read = (name: string) => readFile(at(name), "utf8");
const put = async (name: string, text: string): Promise<void> => {
  await mkdir(join(at(name), ".."), { recursive: true });
  await writeFile(at(name), text);
};

async function open(turns: Turn[]): Promise<void> {
  h = makeHarness(sb, { turns });
  host = await createSessionHost({
    deps: h.deps,
    loaded: await loadCliConfig(h.deps),
    session: { mode: "interactive", allow: ["write"], allowAll: true },
    transport: { notice: () => {} },
    features: { checkpoints: true, review: false, steering: true },
  });
}

const out = async (line: string): Promise<string> => {
  const r = await host.dispatchLine(line);
  expect(r.kind).toBe("output");
  return r.kind === "output" ? r.output : "";
};

const sent = (req: LlmRequest): string =>
  req.messages.flatMap((m) => m.content.map((c) => (c.type === "text" ? c.text : ""))).join("\n");

/** A real edit comes later than the turn's end; the end snapshot is told apart by that time. */
const userEdits = async (name: string, text: string): Promise<void> => {
  await host.session.listCheckpoints();
  await new Promise((r) => setTimeout(r, 30));
  await put(name, text);
};

/** Prompt 1 creates a.txt and new/b.txt and edits keep.txt; prompt 2 edits a.txt again. */
async function twoTurns(more: Turn[] = []): Promise<void> {
  await put("keep.txt", "k0\n");
  await open([
    write("a.txt", "a1\n"), write("new/b.txt", "b1\n"), bash("printf 'k1\\n' > keep.txt"), textReply("A"),
    write("a.txt", "a2\n"), textReply("B"),
    ...more,
  ]);
  await host.prompt("first");
  await host.prompt("second");
}

describe("/rewind redo restores the files too (F2-03 AC4)", () => {
  test("files and conversation are back as before the rewind", async () => {
    await twoTurns();
    const messages = host.session.agent.messages.length;
    await out("/rewind 2");
    expect([has("a.txt"), has("new/b.txt"), await read("keep.txt")]).toEqual([false, false, "k0\n"]);
    const redone = await out("/rewind redo");
    expect(redone).toContain("conversation restored");
    expect(redone).toContain("Restored (3): a.txt, keep.txt, new/b.txt");
    expect([await read("a.txt"), await read("new/b.txt"), await read("keep.txt")]).toEqual(["a2\n", "b1\n", "k1\n"]);
    expect(host.session.agent.messages.length).toBe(messages);
    expect(await out("/rewind redo")).toBe("Nothing to redo.");
  }, 60_000);

  test("a file changed since the rewind is left alone and reported", async () => {
    await twoTurns();
    await out("/rewind 2");
    await put("keep.txt", "mine\n");
    await put("a.txt", "also mine\n");
    const redone = await out("/rewind redo");
    expect(redone).toContain("conflict");
    expect(redone).toContain("a.txt, keep.txt");
    expect([await read("a.txt"), await read("keep.txt"), await read("new/b.txt")]).toEqual(["also mine\n", "mine\n", "b1\n"]);
    // Later undos still take these for the user's.
    const again = await out("/rewind 2 files --preview");
    expect(again).toContain("Conflicts (2): a.txt, keep.txt");
  }, 60_000);

  test("/rewind files is redone without touching the conversation, and can be rewound again", async () => {
    await twoTurns();
    const messages = host.session.agent.messages.length;
    await out("/rewind 1 files");
    expect(await read("a.txt")).toBe("a1\n");
    const redone = await out("/rewind redo");
    expect(redone).not.toContain("conversation");
    expect(await read("a.txt")).toBe("a2\n");
    expect(host.session.agent.messages.length).toBe(messages);
    expect(await out("/rewind 1 files")).toContain("Restored (1): a.txt");
    expect(await read("a.txt")).toBe("a1\n");
  }, 60_000);

  test("after a redo, /undo takes back the last turn as before", async () => {
    await twoTurns();
    await out("/rewind 2");
    await out("/rewind redo");
    expect(await out("/undo")).toContain("Restored (1): a.txt");
    expect([await read("a.txt"), await read("keep.txt")]).toEqual(["a1\n", "k1\n"]);
  }, 60_000);

  test("after a redo, the next /undo goes on from where the last one before the rewind stopped", async () => {
    await twoTurns();
    await out("/undo");
    await out("/rewind 2 files");
    await out("/rewind redo");
    expect(await read("a.txt")).toBe("a1\n");
    await out("/undo");
    expect([has("a.txt"), await read("keep.txt")]).toEqual([false, "k0\n"]);
  }, 60_000);

  test("a user edit that /rewind force overwrote comes back, and stays the user's", async () => {
    await twoTurns();
    await userEdits("a.txt", "mine\n");
    await out("/rewind 1 files force");
    expect(await read("a.txt")).toBe("a1\n");
    await out("/rewind redo");
    expect(await read("a.txt")).toBe("mine\n");
    expect(await out("/undo")).toContain("conflict");
    expect(await read("a.txt")).toBe("mine\n");
  }, 60_000);

  test("a file the agent had deleted is deleted again", async () => {
    await put("old.txt", "old\n");
    await open([bash("rm old.txt"), textReply("A")]);
    await host.prompt("delete it");
    await out("/rewind 1");
    expect(await read("old.txt")).toBe("old\n");
    expect(await out("/rewind redo")).toContain("Removed (1): old.txt");
    expect(has("old.txt")).toBe(false);
  }, 60_000);

  test("the model is not told the files were reverted once the rewind was redone", async () => {
    await twoTurns([textReply("C"), textReply("D")]);
    await out("/rewind 2 files");
    await out("/rewind redo");
    await host.prompt("third");
    expect(sent(h.llm.requests.at(-1)!)).not.toContain("files were reverted");
    await out("/rewind 2 files");
    await host.prompt("fourth");
    expect(sent(h.llm.requests.at(-1)!)).toContain("files were reverted");
  }, 60_000);

  test("a new prompt disarms redo", async () => {
    await twoTurns([textReply("C")]);
    await out("/rewind 2");
    await host.prompt("third");
    expect(await out("/rewind redo")).toBe("Nothing to redo.");
    expect(has("a.txt")).toBe(false);
  }, 60_000);

  test("only the last rewind is redone: a files-only rewind after a chat rewind brings back no messages", async () => {
    await twoTurns();
    await out("/rewind 1 chat");
    const messages = host.session.agent.messages.length;
    await out("/rewind 1 files");
    await out("/rewind redo");
    expect(await read("a.txt")).toBe("a2\n");
    expect(host.session.agent.messages.length).toBe(messages);
  }, 60_000);

  test("/rewind chat is redone without touching files an earlier rewind changed", async () => {
    await twoTurns();
    await out("/rewind 1 files");
    await out("/rewind 1 chat");
    const redone = await out("/rewind redo");
    expect(redone).toContain("conversation restored");
    expect(await read("a.txt")).toBe("a1\n");
  }, 60_000);

  test("after a compaction only the files can be redone, and the output says so", async () => {
    await writeTestConfig(sb, { extra: "[compaction]\nkeep_recent = 2\nllm = false\n" });
    const long = "word ".repeat(200);
    await open([write("a.txt", "a1\n"), textReply(long), textReply(long), textReply(long), write("a.txt", "a2\n"), textReply(long)]);
    for (const text of ["one", "two", "three", "four"]) await host.prompt(text);
    await out("/rewind 1");
    expect(await read("a.txt")).toBe("a1\n");
    expect(await out("/compact")).toContain("Conversation compacted");
    const redone = await out("/rewind redo");
    expect(redone).toContain("conversation can no longer be redone");
    expect(await read("a.txt")).toBe("a2\n");
  }, 60_000);
});
