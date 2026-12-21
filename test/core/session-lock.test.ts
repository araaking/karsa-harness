import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileSink, processStartToken, SessionLockedError, SessionLog, type SessionEntry } from "../../src/core/session-log";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
let path: string;
beforeEach(async () => {
  tmp = await makeTmp();
  path = join(tmp.dir, "s.jsonl");
});
afterEach(async () => {
  await tmp.cleanup();
});

const entry = (seq: number): SessionEntry => ({ type: "user/message", seq, time: seq, data: { text: `m${seq}` } });
const lines = async () => (await readFile(path, "utf8")).trim().split("\n");

describe("session log writer lock", () => {
  test("close waits for pending appends, removes its own lock and is idempotent", async () => {
    const sink = createFileSink(path);
    void sink.append(entry(1));
    await Promise.all([sink.close(), sink.close()]);
    expect(await lines()).toHaveLength(1);
    expect(existsSync(`${path}.lock`)).toBe(false);
    await expect(sink.append(entry(2))).rejects.toThrow("closed");
  });

  test("two sinks of one process share the lock until both are closed", async () => {
    const a = createFileSink(path);
    const b = createFileSink(path);
    await a.append(entry(1));
    await b.append(entry(2));
    await a.close();
    expect(existsSync(`${path}.lock`)).toBe(true);
    await b.close();
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  test("a lock that is no longer ours is left alone", async () => {
    const sink = createFileSink(path);
    await sink.ensureWritable();
    await writeFile(`${path}.lock`, "1 other\n");
    await sink.close();
    expect(await readFile(`${path}.lock`, "utf8")).toBe("1 other\n");
  });

  test("the lock records pid and start time", async () => {
    const sink = createFileSink(path);
    await sink.ensureWritable();
    const [pid, start] = (await readFile(`${path}.lock`, "utf8")).trim().split(" ");
    expect(Number(pid)).toBe(process.pid);
    expect(start).toBe(await processStartToken(process.pid));
    await sink.close();
  });

  // Windows has no cheap start time of a process, so a recycled pid counts as alive there.
  test.skipIf(process.platform === "win32")("a recycled pid is not a live owner", async () => {
    await writeFile(`${path}.lock`, `${process.ppid} not-its-start\n`);
    const sink = createFileSink(path);
    await sink.ensureWritable();
    await sink.close();
  });

  test("the owner of an old pid-only lock is still a live owner", async () => {
    await writeFile(`${path}.lock`, `${process.ppid}\n`);
    const refused = createFileSink(path);
    await expect(refused.ensureWritable()).rejects.toThrow(SessionLockedError);
    await refused.close();
    expect(await readFile(`${path}.lock`, "utf8")).toBe(`${process.ppid}\n`);
  });

  test("a locked log is reported once, not once per entry", async () => {
    await writeFile(`${path}.lock`, `${process.ppid}\n`);
    const errors: unknown[] = [];
    const log = new SessionLog({ sink: createFileSink(path), header: { id: "s", cwd: "/", model: "m" }, now: () => 1, onError: (e) => errors.push(e) });
    await log.writeHeader();
    await log.append("user/message", { text: "a" });
    await log.append("turn/end", { reason: "end_turn" });
    expect(errors).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
  });

  test("a torn tail is not touched while another writer holds the lock", async () => {
    await writeFile(path, `${JSON.stringify(entry(1))}\n{"torn`);
    await writeFile(`${path}.lock`, `${process.ppid}\n`);
    await expect(createFileSink(path).ensureWritable()).rejects.toThrow(SessionLockedError);
    expect(await readFile(path, "utf8")).toEndWith('{"torn');
  });
});
