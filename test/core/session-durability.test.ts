import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { replaySession } from "../../src/core";
import { createFileSink, type SessionEntry } from "../../src/core/session-log";
import { readStoredSession } from "../../src/cli/store/session-store";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const header = { type: "session", version: 1, id: "s1", createdAt: 1, cwd: "/w", model: "m" } as const;
const entry = (seq: number): SessionEntry =>
  ({ type: "user/message", seq, time: seq, data: { text: `m${seq}` } }) as SessionEntry;

async function linesOf(path: string): Promise<unknown[]> {
  const text = await readFile(path, "utf8");
  return text
    .trim()
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as unknown);
}

describe("reading a stored log in pieces (F2-19 f)", () => {
  test("gives what reading it whole gives, across chunk boundaries, with multibyte text and a torn tail", async () => {
    // Lines longer than one read chunk (1 MiB), with 3-byte characters that straddle a boundary.
    const big = "日本語 ".repeat(150_000);
    const lines = [
      JSON.stringify(header),
      JSON.stringify({ type: "user/message", seq: 1, time: 1, data: { text: big } }),
      "",
      "not json",
      JSON.stringify({ type: "user/message", seq: 2, time: 2, data: { text: `${big}end` } }),
      '{"type":"user/mess',
    ];
    const path = join(tmp.dir, "session.jsonl");
    await writeFile(path, lines.join("\r\n"), "utf8");
    const stored = await readStoredSession(tmp.dir, path);
    const whole = replaySession(await readFile(path, "utf8"), { tolerant: true });
    if (!whole.ok) throw new Error(whole.error);
    expect(stored.replay).toEqual(whole.replay);
    expect(stored.entries).toEqual(whole.log.entries);
    expect(stored.tornTail).toBe(true);
    expect(stored.skippedLines).toEqual([4]);
    await expect(readStoredSession(tmp.dir, path, { strict: true })).rejects.toThrow("Line 4 of the session log is not a valid entry.");
  });
});

describe("createFileSink durability", () => {
  test("a torn last line is truncated on open, then appends continue cleanly", async () => {
    const path = join(tmp.dir, "session.jsonl");
    await writeFile(
      path,
      JSON.stringify(header) + "\n" + JSON.stringify(entry(1)) + "\n" + '{"type":"user/mess',
      "utf8",
    );
    const sink = createFileSink(path);
    await sink.append(entry(2));
    const lines = await linesOf(path);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatchObject({ seq: 2 });
  });

  test("a complete last line without a newline is kept and separated", async () => {
    const path = join(tmp.dir, "session.jsonl");
    await writeFile(path, JSON.stringify(header) + "\n" + JSON.stringify(entry(1)), "utf8");
    const sink = createFileSink(path);
    await sink.append(entry(2));
    const lines = await linesOf(path);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatchObject({ seq: 1 });
    expect(lines[2]).toMatchObject({ seq: 2 });
  });

  test("a stale lock from a dead pid is broken and replaced with ours", async () => {
    const path = join(tmp.dir, "session.jsonl");
    await writeFile(`${path}.lock`, "4194303\n", "utf8"); // almost certainly no such live pid
    const sink = createFileSink(path);
    await sink.append(entry(1));
    expect(await readFile(`${path}.lock`, "utf8")).toContain(String(process.pid));
    expect(await linesOf(path)).toHaveLength(1);
  });

  test("held concurrently, a second sink's appends do not interleave lines", async () => {
    const path = join(tmp.dir, "session.jsonl");
    const sink = createFileSink(path);
    await Promise.all([sink.append(entry(1)), sink.append(entry(2)), sink.append(entry(3))]);
    const lines = await linesOf(path);
    expect(lines.map((l) => (l as { seq: number }).seq)).toEqual([1, 2, 3]);
  });

  test("torn multibyte UTF-8 tail is truncated cleanly without eating the previous line", async () => {
    const path = join(tmp.dir, "session.jsonl");
    const validPrefix = Buffer.from(JSON.stringify(header) + "\n" + JSON.stringify(entry(1)) + "\n", "utf8");
    const brokenUtf8 = Buffer.from([0xf0, 0x9f, 0x9a]); // incomplete 4-byte emoji
    await writeFile(path, Buffer.concat([validPrefix, Buffer.from('{"text":"', "utf8"), brokenUtf8]));
    const sink = createFileSink(path);
    await sink.append(entry(2));
    const lines = await linesOf(path);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatchObject({ seq: 1 });
    expect(lines[2]).toMatchObject({ seq: 2 });
  });

  test("two distinct sink instances on the same path serialize appends cleanly", async () => {
    const path = join(tmp.dir, "session.jsonl");
    const a = createFileSink(path);
    const b = createFileSink(path);
    await a.append({ type: "session", version: 1, id: "s1", createdAt: 1, cwd: "/w", model: "m" } as SessionEntry);
    await Promise.all([a.append(entry(1)), b.append(entry(2)), a.append(entry(3)), b.append(entry(4))]);
    const lines = await linesOf(path);
    expect(lines).toHaveLength(5);
    expect(lines.slice(1).map((l) => (l as { seq: number }).seq).sort()).toEqual([1, 2, 3, 4]);
  });
});
