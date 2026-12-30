import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionDir, sessionLogPath } from "../../src/config";
import { findSessionFolder, listStoredSessions, makeTitle, readStoredConversation, summarizeLogHead, saveStoredTitle, TITLE_MAX } from "../../src/cli/store/session-list";
import { makeSandbox, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const header = (cwd: string, id: string) => JSON.stringify({ type: "session", version: 1, id, createdAt: 1, cwd, model: "m" });
const userLine = (seq: number, text: string) => JSON.stringify({ type: "user/message", seq, time: 1, data: { text, contextBlocks: ["<environment>x</environment>"] } });

function makeSession(cwd: string, id: string, at: number, lines: string[], mtimeSec?: number): string {
  const dir = sessionDir(sb.home, cwd, id, at);
  mkdirSync(dir, { recursive: true });
  writeFileSync(sessionLogPath(dir), `${lines.join("\n")}\n`);
  if (mtimeSec !== undefined) utimesSync(sessionLogPath(dir), mtimeSec, mtimeSec);
  return dir;
}

describe("titles", () => {
  test("one line, cut at TITLE_MAX with an ellipsis; blank text has no title", () => {
    expect(makeTitle("  hello\n  world  ")).toBe("hello world");
    expect(makeTitle("x".repeat(500))!.length).toBe(TITLE_MAX);
    expect(makeTitle("x".repeat(500))!.endsWith("...")).toBe(true);
    expect(makeTitle("x".repeat(TITLE_MAX))).toBe("x".repeat(TITLE_MAX));
    expect(makeTitle("  \n ")).toBeUndefined();
  });

  test("the first user text (not the context blocks) and the header cwd; a cut-off last line is ignored", () => {
    const text = [header("/p", "a"), userLine(1, "first words"), userLine(2, "later"), '{"type":"user/message","seq":3,"da'].join("\n");
    expect(summarizeLogHead(text)).toEqual({ cwd: "/p", title: "first words" });
    expect(summarizeLogHead(header("/p", "a"))).toEqual({ cwd: "/p" });
    expect(summarizeLogHead("")).toEqual({});
    expect(summarizeLogHead("not json\n[1]\n42")).toEqual({});
  });
});

describe("finding and reading a stored session", () => {
  test("by exact id within the cwd; 'last', unknown ids and other folders are not found", async () => {
    const dir = makeSession(sb.cwd, "abc123", Date.UTC(2026, 0, 1), [header(sb.cwd, "abc123"), userLine(1, "hi")]);
    expect(await findSessionFolder(sb.home, sb.cwd, "abc123")).toBe(dir);
    expect(await findSessionFolder(sb.home, sb.cwd, "last")).toBeUndefined();
    expect(await findSessionFolder(sb.home, sb.cwd, "nope")).toBeUndefined();
    expect(await findSessionFolder(sb.home, sb.cwd, "../abc123")).toBeUndefined();
    expect(await findSessionFolder(sb.home, join(sb.root, "other"), "abc123")).toBeUndefined();
  });

  test("the conversation of a stored session; undefined for an unknown one", async () => {
    makeSession(sb.cwd, "abc123", Date.UTC(2026, 0, 1), [header(sb.cwd, "abc123"), userLine(1, "hi")]);
    expect(await readStoredConversation(sb.home, sb.cwd, "abc123")).toEqual([{ kind: "user", text: "hi" }]);
    expect(await readStoredConversation(sb.home, sb.cwd, "zzz")).toBeUndefined();
  });
});

describe("listing", () => {
  test("newest first by last write, across projects when no cwd is given; folders without a log are not sessions", async () => {
    const other = join(sb.root, "other-project");
    makeSession(sb.cwd, "old", Date.UTC(2026, 0, 1), [header(sb.cwd, "old"), userLine(1, "old one")], 1_700_000_000);
    makeSession(other, "mid", Date.UTC(2026, 0, 2), [header(other, "mid"), userLine(1, "other project")], 1_700_001_000);
    makeSession(sb.cwd, "new", Date.UTC(2026, 0, 3), [header(sb.cwd, "new"), userLine(1, "newest")], 1_700_002_000);
    mkdirSync(join(sb.home, "sessions", "junk-folder"), { recursive: true });
    mkdirSync(sessionDir(sb.home, sb.cwd, "nolog", Date.UTC(2026, 0, 4)), { recursive: true });

    const all = await listStoredSessions(sb.home, { offset: 0, limit: 10 });
    expect(all.sessions.map((s) => s.sessionId)).toEqual(["new", "mid", "old"]);
    expect(all.sessions[1]).toMatchObject({ cwd: other, title: "other project" });
    expect(all.hasMore).toBe(false);

    const mine = await listStoredSessions(sb.home, { cwd: sb.cwd, offset: 0, limit: 10 });
    expect(mine.sessions.map((s) => s.sessionId)).toEqual(["new", "old"]);
    expect(mine.sessions[0]!.updatedAt).toBe(new Date(1_700_002_000_000).toISOString());
  });

  test("offset and limit page through the sessions", async () => {
    for (let i = 0; i < 5; i++) {
      makeSession(sb.cwd, `s${i}`, Date.UTC(2026, 0, 1 + i), [header(sb.cwd, `s${i}`), userLine(1, `t${i}`)], 1_700_000_000 + i);
    }
    const p1 = await listStoredSessions(sb.home, { cwd: sb.cwd, offset: 0, limit: 2 });
    expect(p1.sessions.map((s) => s.sessionId)).toEqual(["s4", "s3"]);
    expect(p1.hasMore).toBe(true);
    const p3 = await listStoredSessions(sb.home, { cwd: sb.cwd, offset: 4, limit: 2 });
    expect(p3.sessions.map((s) => s.sessionId)).toEqual(["s0"]);
    expect(p3.hasMore).toBe(false);
    expect((await listStoredSessions(sb.home, { cwd: sb.cwd, offset: 99, limit: 2 })).sessions).toEqual([]);
  });

  test("an unchanged log is not read again; a changed one and a new title are seen", async () => {
    const line = (text: string) => [header(sb.cwd, "s"), userLine(1, text)].join("\n") + "\n";
    const dir = makeSession(sb.cwd, "s", Date.UTC(2026, 0, 1), [header(sb.cwd, "s"), userLine(1, "first")], 1_700_000_000);
    const title = async () => (await listStoredSessions(sb.home, { offset: 0, limit: 5 })).sessions[0]!.title;
    expect(await title()).toBe("first");
    // Same size and time, so what is known of it still counts.
    writeFileSync(sessionLogPath(dir), line("third"));
    utimesSync(sessionLogPath(dir), 1_700_000_000, 1_700_000_000);
    expect(await title()).toBe("first");
    utimesSync(sessionLogPath(dir), 1_700_000_001, 1_700_000_001);
    expect(await title()).toBe("third");
    await saveStoredTitle(dir, "renamed");
    expect(await title()).toBe("renamed");
  });

  test("a project with no sessions, or no sessions folder at all, is an empty list", async () => {
    expect(await listStoredSessions(sb.home, { offset: 0, limit: 5 })).toEqual({ sessions: [], hasMore: false });
    expect(await listStoredSessions(sb.home, { cwd: sb.cwd, offset: 0, limit: 5 })).toEqual({ sessions: [], hasMore: false });
  });
});
