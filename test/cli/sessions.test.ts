import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { pruneSpillOutputs } from "../../src/cli/store/session-retention";
import { sessionDir, sessionLogPath } from "../../src/config";
import { describeCoverage, searchStoredSessionsDetailed } from "../../src/cli/commands/sessions";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadSessionForChat } from "../../src/cli/store/session-store";
import { previewResumedMessages } from "../../src/cli/frontends/chat/chat-format";
import { listStoredSessions } from "../../src/cli/store/session-list";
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

  test("--search finds sessions by content with a snippet, and misses cleanly", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions", "--search", "hello"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("sess0001");
    expect(out).toContain("hello there");
    const miss = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions", "--search", "zzabsentzz"], miss.deps)).toBe(0);
    expect(miss.out.text()).toContain("No sessions match");
  });

  test("BUG-40: --search says on stderr when it skipped an oversized log, and what the limits are", async () => {
    await seedSession();
    // A sparse 51 MB log: over the 50 MB scan limit, but costs no disk and no time.
    const big = sessionDir(sb.home, sb.cwd, "big00001", Date.now() - 1000);
    await mkdir(big, { recursive: true });
    await writeFile(sessionLogPath(big), "");
    await truncate(sessionLogPath(big), 51 * 1024 * 1024);
    const h = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions", "--search", "zzabsentzz"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("No sessions match");
    expect(h.err.text()).toContain("searched 1 of 2 sessions (skipped 1 log larger than 50 MB");
    expect(h.err.text()).toContain("--cwd");
    // A complete search stays quiet.
    const ok = makeHarness(sb, { stdin: scriptedStdin([]) });
    await runCli(["sessions", "--search", "hello", "--cwd", sb.cwd], ok.deps);
    expect(ok.out.text()).toContain("sess0001");
  });

  test("BUG-40: the scan limit is reported and --cwd widens it", async () => {
    await seedSession();
    const second = sessionDir(sb.home, sb.cwd, "second01", Date.now() + 5000);
    await mkdir(second, { recursive: true });
    await writeFile(sessionLogPath(second), "");
    const a = await searchStoredSessionsDetailed(sb.home, "hello", { maxScan: 1 });
    expect(a.coverage).toMatchObject({ searched: 1, total: 2, skippedBeyondLimit: 1, skippedLarge: 0, maxScan: 1 });
    expect(describeCoverage(a.coverage)).toContain("1 older than the newest 1");
    const b = await searchStoredSessionsDetailed(sb.home, "hello", { cwd: sb.cwd });
    expect(b.coverage.maxScan).toBeGreaterThan(200);
    expect(describeCoverage(b.coverage)).toBeUndefined();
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

  test.skipIf(process.platform === "win32")("--branch writes a private folder (0700) and log (0600)", async () => {
    await seedSession();
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    const deps = { ...h.deps, newSessionId: () => "branch03" };
    expect(await runCli(["sessions", "--branch", "sess0001"], deps)).toBe(0);
    const branch = await loadSessionForChat(sb.home, sb.cwd, "branch03");
    expect((await stat(branch.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(branch.logPath)).mode & 0o777).toBe(0o600);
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

  test("after /compact the project instructions and the environment are still sent (BUG-47)", async () => {
    await Bun.write(join(sb.cwd, "AGENTS.md"), "# Rules\nPROJECT-RULE-MARKER: never push to main\n");
    await Bun.write(join(sb.cwd, "big.txt"), "x".repeat(6000));
    const turns = [
      ...Array.from({ length: 12 }, (_, i) => toolCallTurn([{ id: `r${i}`, name: "read", args: { path: "big.txt" } }])),
      textReply("done reading"),
      textReply("## Goal\nread the file"), // the /compact summarizer
      textReply("still here"),
    ];
    const h = makeHarness(sb, { turns, stdin: scriptedStdin(["read it", "/compact", "go on", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Conversation compacted.");
    const sent = JSON.stringify(h.llm.requests.at(-1)!.messages);
    expect(sent).toContain("<compaction>");
    expect(sent.split("PROJECT-RULE-MARKER")).toHaveLength(2);
    expect(sent.split("<environment>")).toHaveLength(2);
    const stored = await loadSessionForChat(sb.home, sb.cwd, "sess0001");
    // Replay rebuilds the request the live session sent after compacting (the reply comes after it).
    expect(stored.replay.messages.slice(0, -1)).toEqual(h.llm.requests.at(-1)!.messages);
    const shown = previewResumedMessages(stored.replay.messages.slice(0, 1));
    expect(shown).toEqual(["  you: (summary of earlier work)"]);
  });

  test("--search tolerates corrupt lines, strips ANSI from snippet, and rejects --model without --resume", async () => {
    await seedSession();
    const stored = await loadSessionForChat(sb.home, sb.cwd, "sess0001");
    const logPath = join(stored.dir, "session.jsonl");
    const { appendFile } = await import("node:fs/promises");
    await appendFile(logPath, "{corrupt json\n", "utf8");
    await appendFile(
      logPath,
      JSON.stringify({ type: "user/message", seq: 99, time: 99, data: { text: "\u001b[31msecret\u001b[0m ansiTerm" } }) + "\n",
      "utf8",
    );

    const hit = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions", "--search", "ansiTerm"], hit.deps)).toBe(0);
    expect(hit.out.text()).toContain("sess0001");
    expect(hit.out.text()).toContain("secret ansiTerm");
    expect(hit.out.text()).not.toContain("\u001b[31m");

    const bad = makeHarness(sb, { stdin: scriptedStdin([]) });
    expect(await runCli(["sessions", "--search", "hello", "--model", "x"], bad.deps)).toBe(2);
    expect(bad.err.text()).toContain("--model");
  });
});

/** A chat run in another folder that leaves a session behind, later than `seedSession`'s. */
async function seedElsewhere(name: string, id: string, prompt: string): Promise<string> {
  const folder = join(sb.root, name);
  await mkdir(folder, { recursive: true });
  const h = makeHarness(sb, { turns: [textReply("elsewhere answer")], stdin: scriptedStdin([prompt, "/exit"]) });
  const later = Date.UTC(2026, 11, 10);
  expect(await runCli(["chat"], { ...h.deps, cwd: folder, newSessionId: () => id, now: () => later })).toBe(0);
  return folder;
}

/** `karsa <args>` run from `folder`, with one model reply. */
async function runIn(folder: string, args: string[], lines: string[] = []) {
  await mkdir(folder, { recursive: true });
  const h = makeHarness(sb, { turns: [textReply("again")], stdin: scriptedStdin(lines) });
  const code = await runCli(args, { ...h.deps, cwd: folder, newSessionId: () => "fresh001" });
  return { code, out: h.out.text(), err: h.err.text(), sent: JSON.stringify(h.llm.requests[0]?.messages ?? []) };
}

describe("--resume last (BUG-69)", () => {
  test("picks this folder's session even when another folder has a newer one, without a notice", async () => {
    await seedSession();
    await seedElsewhere("elsewhere", "other001", "newer prompt elsewhere");
    const got = await runIn(sb.cwd, ["run", "-p", "go on", "--resume", "last"]);
    expect(got.code).toBe(0);
    expect(got.sent).toContain("hello there");
    expect(got.sent).not.toContain("newer prompt elsewhere");
    expect(got.err).not.toContain("resuming the session from");
  });

  test("a folder without sessions takes the newest anywhere and says where from (run: stderr)", async () => {
    await seedSession();
    const other = await seedElsewhere("elsewhere", "other001", "newer prompt elsewhere");
    const got = await runIn(join(sb.root, "third"), ["run", "-p", "go on", "--resume", "last"]);
    expect(got.code).toBe(0);
    expect(got.sent).toContain("newer prompt elsewhere");
    expect(got.err).toContain(`resuming the session from ${other}`);
    expect(got.out).not.toContain("resuming the session from");
  });

  test("chat --resume last, /resume last and sessions --branch last say it too", async () => {
    const other = await seedElsewhere("elsewhere", "other001", "newer prompt elsewhere");
    const third = join(sb.root, "third");
    const note = `resuming the session from ${other}`;
    expect((await runIn(third, ["chat", "--resume", "last"], ["/exit"])).out).toContain(note);
    expect((await runIn(third, ["chat"], ["/resume last", "/exit"])).out).toContain(note);
    expect((await runIn(third, ["sessions", "--branch", "last"], ["/exit"])).out).toContain(note);
  });

  /** Folders that are newer than any session but hold no log: a paste never sent, an empty log. */
  async function leftovers(folder: string): Promise<void> {
    await mkdir(join(sessionDir(sb.home, folder, "paste001", Date.UTC(2026, 11, 12)), "outputs"), { recursive: true });
    const empty = sessionDir(sb.home, folder, "empty001", Date.UTC(2026, 11, 13));
    await mkdir(empty, { recursive: true });
    await writeFile(sessionLogPath(empty), "");
  }

  test("passes over newer folders that have no log to read, in this folder first", async () => {
    await seedSession();
    await seedElsewhere("elsewhere", "other001", "newer prompt elsewhere");
    await leftovers(sb.cwd);
    const got = await runIn(sb.cwd, ["run", "-p", "go on", "--resume", "last"]);
    expect(got.code).toBe(0);
    expect(got.sent).toContain("hello there");
    expect(got.err).not.toContain("resuming the session from");
    // The other reader of this folder's "last".
    expect((await runIn(sb.cwd, ["trajectory", "export", "last"])).out).toContain("hello there");
  });

  test("and then anywhere: leftovers neither count as this folder's session nor as the newest one", async () => {
    const other = await seedElsewhere("elsewhere", "other001", "newer prompt elsewhere");
    const third = join(sb.root, "third");
    await leftovers(third);
    await leftovers(other);
    const got = await runIn(third, ["run", "-p", "go on", "--resume", "last"]);
    expect(got.code).toBe(0);
    expect(got.sent).toContain("newer prompt elsewhere");
    expect(got.err).toContain(`resuming the session from ${other}`);
  });

  test("an id from another folder is what the user named: no notice", async () => {
    await seedSession();
    const got = await runIn(join(sb.root, "third"), ["run", "-p", "go on", "--resume", "sess0001"]);
    expect(got.code).toBe(0);
    expect(got.err).not.toContain("resuming the session from");
  });
});

describe("sessions output is cleaned (BUG-65)", () => {
  test("list and --search print no control bytes from a title or a folder", async () => {
    const osc = "\u001b]52;c;aGVsbG8=\u0007\u001b[2J";
    const folder = `${sb.cwd}${osc}`;
    const dir = sessionDir(sb.home, folder, "evil0001", Date.UTC(2026, 11, 9));
    await mkdir(dir, { recursive: true });
    const header = { type: "session", version: 1, id: "evil0001", createdAt: 1, cwd: folder, model: "fake-model" };
    const entry = { type: "user/message", seq: 1, time: 1, data: { text: `needle ${osc}title` } };
    await writeFile(sessionLogPath(dir), `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
    for (const args of [["sessions"], ["sessions", "--search", "needle"]]) {
      const h = makeHarness(sb, { stdin: scriptedStdin([]) });
      expect(await runCli(args, h.deps)).toBe(0);
      const out = h.out.text();
      expect(out).toContain("evil0001");
      expect(out).toContain("title");
      expect(out.replaceAll("\n", "")).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    }
  });
});

describe("session retention and spill cap (F1-18)", () => {
  const DAY = 86_400_000;

  /** A stored session folder whose log is `daysOld` days old. */
  async function stored(id: string, daysOld: number, opts: { lockedBy?: number } = {}): Promise<string> {
    const dir = sessionDir(sb.home, sb.cwd, id, Date.UTC(2026, 11, 9) - daysOld * DAY);
    await mkdir(dir, { recursive: true });
    await writeFile(sessionLogPath(dir), "{}\n");
    if (opts.lockedBy !== undefined) await writeFile(`${sessionLogPath(dir)}.lock`, `${opts.lockedBy}\n`);
    const when = new Date(Date.UTC(2026, 11, 9) - daysOld * DAY);
    await utimes(sessionLogPath(dir), when, when);
    return dir;
  }

  async function prune(...args: string[]): Promise<string> {
    const h = makeHarness(sb, {});
    h.deps.now = () => Date.UTC(2026, 11, 9);
    expect(await runCli(["sessions", "prune", ...args], h.deps)).toBe(0);
    return h.out.text();
  }

  test("prune: --dry-run removes nothing; then only old, unlocked sessions go, and no symlink is followed", async () => {
    const old = await stored("old00001", 40);
    const fresh = await stored("new00001", 2);
    const locked = await stored("lock0001", 40, { lockedBy: process.pid });
    const outside = join(sb.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(old, "outputs"));
    expect(await prune("--older-than", "30d", "--dry-run")).toContain("Would remove 1 session(s)");
    expect(existsSync(old)).toBe(true);
    const out = await prune("--older-than", "30d");
    expect(out).toContain("Removed 1 session(s)");
    expect(out).toContain("skipped 1 active/locked");
    expect([old, fresh, locked].map((d) => existsSync(d))).toEqual([false, true, true]);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  test.each([
    ["0 (the default)", "", true],
    ["30", "[sessions]\nretention_days = 30\n", false],
  ])("[sessions] retention_days = %s", async (_name, extra, kept) => {
    await writeTestConfig(sb, { extra });
    const old = await stored("old00001", 40);
    const locked = await stored("lock0001", 40, { lockedBy: process.pid });
    const h = makeHarness(sb, { turns: [textReply("hi")], stdin: scriptedStdin(["hello", "/exit"]) });
    h.deps.now = () => Date.UTC(2026, 11, 9);
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(existsSync(old)).toBe(kept);
    expect(existsSync(locked)).toBe(true);
    if (!kept) expect(h.err.text()).toMatch(/removed 1 session.*older than 30 days/i);
  });

  test("the spill cap is applied during the session, keeping the newest output", async () => {
    await writeTestConfig(sb, { extra: "[sessions]\nmax_spill_mb = 1\n" });
    const chunk = (id: string, n: number) => toolCallTurn([{ id, name: "bash", args: { command: `head -c ${n} /dev/zero | tr '\\0' ${id}` } }]);
    let seen: string[] = [];
    const outputs = async () => {
      const root = join(sb.home, "sessions");
      const [project] = await readdir(root);
      const [session] = await readdir(join(root, project!));
      return (await readdir(join(root, project!, session!, "outputs"))).sort();
    };
    const h = makeHarness(sb, {
      turns: [
        chunk("a", 600_000),
        chunk("b", 600_000),
        async function* () {
          seen = await outputs();
          yield* textReply("done");
        },
      ],
      stdin: scriptedStdin(["go", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "bash"], h.deps)).toBe(0);
    expect(seen).toEqual(["b.txt"]);
  });

  test("a symlinked outputs/ folder is never pruned, and the newest file is kept even over the cap", async () => {
    const outside = join(sb.root, "precious");
    await mkdir(outside);
    await writeFile(join(outside, "x.txt"), "x".repeat(100));
    const link = join(sb.root, "outputs-link");
    await symlink(outside, link);
    expect(pruneSpillOutputs(link, 1).removed).toBe(0);
    expect(existsSync(join(outside, "x.txt"))).toBe(true);

    const dir = join(sb.root, "outputs");
    await mkdir(dir);
    await writeFile(join(dir, "older.txt"), "o".repeat(100));
    await utimes(join(dir, "older.txt"), new Date(1000), new Date(1000));
    await writeFile(join(dir, "newest.txt"), "n".repeat(100));
    expect(pruneSpillOutputs(dir, 10).removed).toBe(1);
    expect(await readdir(dir)).toEqual(["newest.txt"]);
  });
});
