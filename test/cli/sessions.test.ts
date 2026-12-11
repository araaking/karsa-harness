import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadSessionForChat } from "../../src/cli/session-store";
import { listStoredSessions } from "../../src/cli/acp-store";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

/** One chat run that leaves a session (sess0001) behind. */
async function seedSession(): Promise<void> {
  const h = makeHarness(sb, { turns: [textReply("first answer")], stdin: scriptedStdin(["hello there", "/exit"]) });
  expect(await runCli(["chat"], h.deps)).toBe(0);
}

describe("karsa sessions", () => {
  test("lists sessions with their title and folder", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("sess0001");
    expect(out).toContain("hello there");
    expect(out).toContain(sb.cwd);
  });

  test("--resume continues the same log", async () => {
    await seedSession();
    const h = makeHarness(sb, {
      turns: [textReply("second answer")],
      stdin: scriptedStdin(["again", "/exit"]),
    });
    expect(await runCli(["sessions", "--resume", "sess0001"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Resumed session sess0001");
    // The model saw the earlier exchange.
    const sent = h.llm.requests[0]!.messages;
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("chat --resume finds a session from another folder", async () => {
    await seedSession();
    const other = join(sb.root, "elsewhere");
    await mkdir(other, { recursive: true });
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    const deps = { ...h.deps, cwd: other };
    expect(await runCli(["chat", "--resume", "sess0001"], deps)).toBe(0);
    expect(h.out.text()).toContain("Resumed session sess0001");
  });

  test("--branch copies the log into a new session that replays the same prefix", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    const deps = { ...h.deps, newSessionId: () => "branch01" };
    expect(await runCli(["sessions", "--branch", "sess0001"], deps)).toBe(0);
    expect(h.out.text()).toContain("Branched sess0001 -> branch01");

    const branch = await loadSessionForChat(sb.home, sb.cwd, "branch01");
    expect(branch.replay.header.parentId).toBe("sess0001");
    expect(branch.replay.header.branchFromSeq).toBe(3); // user, assistant, turn/end
    const original = await loadSessionForChat(sb.home, sb.cwd, "sess0001");
    expect(branch.replay.messages).toEqual(original.replay.messages);

    const listed = await listStoredSessions(sb.home, { offset: 0, limit: 10 });
    const b = listed.sessions.find((s) => s.sessionId === "branch01");
    expect(b?.parentId).toBe("sess0001");
  });

  test("--branch --at <seq> copies only that prefix", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    const deps = { ...h.deps, newSessionId: () => "branch02" };
    expect(await runCli(["sessions", "--branch", "sess0001", "--at", "1"], deps)).toBe(0);
    const branch = await loadSessionForChat(sb.home, sb.cwd, "branch02");
    expect(branch.replay.header.branchFromSeq).toBe(1);
    expect(branch.replay.messages).toHaveLength(1);
    // The original is untouched.
    const original = await loadSessionForChat(sb.home, sb.cwd, "sess0001");
    expect(original.replay.header.parentId).toBeUndefined();
    expect(original.replay.messages).toHaveLength(2);
  });

  test("chat --list prints this folder's sessions and leaves", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["chat", "--list"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("sess0001");
    expect(h.llm.calls).toBe(0);
  });

  test("/sessions and /compact work inside the chat", async () => {
    await Bun.write(join(sb.cwd, "big.txt"), "x".repeat(6000));
    const turns = [
      ...Array.from({ length: 12 }, (_, i) =>
        toolCallTurn([{ id: `r${i}`, name: "read", args: { path: "big.txt" } }]),
      ),
      textReply("done reading"),
    ];
    const h = makeHarness(sb, { turns, stdin: scriptedStdin(["read it", "/sessions", "/compact", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("sess0001");
    expect(out).toContain("Conversation compacted.");
    const stored = await loadSessionForChat(sb.home, sb.cwd, "sess0001");
    expect(JSON.stringify(stored.entries.map((e) => e.type))).toContain("compaction/run");
    expect(JSON.stringify(stored.replay.messages[0])).toContain("<compaction>");
  });
});
