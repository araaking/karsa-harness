// F2-06: background bash jobs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLiveGroups, liveBashGroups } from "../../src/shared/live-groups";
import { isPidAlive } from "../../src/shared/process-tree";
import { createTools } from "../../src/tools";
import { createBashTool, type BashDetails } from "../../src/tools/bash";
import { createJobManager, createJobTool, TextTail, type JobManager } from "../../src/tools/jobs";
import { makeFakeBwrap } from "../support/fake-bwrap";
import { posixOnly, writePid } from "../support/platform";
import { byName, makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
let outputsDir: string;
let managers: JobManager[] = [];
beforeEach(async () => {
  tmp = await makeTmp();
  outputsDir = join(tmp.dir, "outputs");
});
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.closeAll()));
  await tmp.cleanup();
});

function manager(extra: Partial<Parameters<typeof createJobManager>[0]> = {}): JobManager {
  const m = createJobManager({ cwd: tmp.dir, ...extra });
  managers.push(m);
  return m;
}
function started(m: JobManager, command: string): string {
  const r = m.start(command);
  if (!r.ok) throw new Error(r.error);
  return r.id;
}
/** A job whose process never ran: the test gives the manager its output, chunk by chunk. */
function fed(m: JobManager) {
  const stdout = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { pid: undefined, stdout, stderr: new EventEmitter(), kill: () => true });
  const r = m.adopt({
    command: "fed",
    child: child as unknown as ChildProcess,
    output: "",
    decoders: [new TextDecoder(), new TextDecoder()],
    onChunk: () => {},
    onDone: () => {},
    outputPath: join(outputsDir, "fed.txt"),
  });
  if (!r.ok) throw new Error(r.error);
  return { id: r.id, write: (chunk: Buffer) => void stdout.emit("data", chunk), close: () => void child.emit("close", 0) };
}
const bash = (extra: Partial<Parameters<typeof createBashTool>[0]> = {}) => createBashTool({ cwd: tmp.dir, outputsDir, ...extra });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(25);
  return check();
}
/** The pid a command wrote to `name` in the working folder. */
async function pidFrom(name: string): Promise<number> {
  const file = join(tmp.dir, name);
  await until(() => existsSync(file));
  await sleep(50);
  const pid = Number((await readFile(file, "utf8")).trim());
  expect(pid).toBeGreaterThan(1);
  return pid;
}
const dies = (pid: number) => until(() => !isPidAlive(pid));
const propsOf = (tool: { parameters: unknown }) => Object.keys((tool.parameters as { properties: object }).properties);

describe("job manager", () => {
  test("the output ring is bounded and says what it dropped", async () => {
    const m = manager({ ringKb: 16 });
    const id = started(m, "seq 1 20000");
    await m.wait(id, undefined, 10_000);
    const out = m.output(id, 1_000_000)!;
    expect(out.length).toBeLessThan(16 * 1024 + 100);
    expect(out).toContain("earlier chars dropped");
    expect(out.trimEnd().endsWith("20000")).toBe(true);
    expect(m.status(id)!.droppedBytes).toBeGreaterThan(0);
  });

  test("however the bytes are split, the ring holds the same end and drops the same count", () => {
    const size = 16 * 1024;
    // Characters of 2, 3 and 4 bytes, and a surrogate pair that the last cut goes through.
    const full = `${"é中😀\n".repeat(20_000)}😀${"x".repeat(size - 1)}`;
    const bytes = Buffer.from(full);
    const expected = `[...${full.length - size} earlier chars dropped]\n${full.slice(-size)}`;
    expect(full.slice(-size).charCodeAt(0)).toBe(0xde00);
    // In one piece, byte by byte, in tiny pieces, and in pieces of more than twice the size.
    for (const piece of [bytes.length, 1, 7, 70_000]) {
      const m = manager({ ringKb: 16 });
      const job = fed(m);
      for (let at = 0; at < bytes.length; at += piece) {
        job.write(bytes.subarray(at, at + piece));
        // A read on the way cuts the ring, and must not change what comes out at the end.
        if (at % 7000 === 0) m.status(job.id);
      }
      job.close();
      expect(m.output(job.id, 1_000_000)).toBe(expected);
      expect(m.status(job.id)!.droppedBytes).toBe(full.length - size);
    }
  });

  test("a ring is cut at twice its size, not on every chunk, and when read", () => {
    const size = 1000;
    const tail = new TextTail(size);
    let most = 0;
    for (let i = 0; i < 100; i++) {
      tail.push("y".repeat(70));
      most = Math.max(most, tail.held);
    }
    expect(most).toBeGreaterThan(size);
    expect(most).toBeLessThanOrEqual(2 * size);
    expect([tail.dropped, tail.held]).toEqual([7000 - size, size]);
    expect(tail.take()).toBe("y".repeat(size));
    tail.push("z");
    expect([tail.read(), tail.dropped]).toEqual(["z", 0]);
  });

  test("a finished job holds no more than the size of its ring, also when more arrives", () => {
    const size = 16 * 1024;
    const sealed: TextTail[] = [];
    const seal = TextTail.prototype.seal;
    TextTail.prototype.seal = function (this: TextTail) {
      sealed.push(this);
      seal.call(this);
    };
    try {
      const job = fed(manager({ ringKb: 16 }));
      for (let i = 0; i < 30; i++) job.write(Buffer.from("y".repeat(1000)));
      job.close();
      expect(sealed.map((t) => t.held)).toEqual([size]);
      // What a process left behind writes after the job ended.
      job.write(Buffer.from("z".repeat(1000)));
      expect(sealed[0]!.held).toBe(size);
    } finally {
      TextTail.prototype.seal = seal;
    }
  });

  test("wait honours an abort", async () => {
    const m = manager();
    const id = started(m, "sleep 30");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await m.wait(id, ac.signal, 30_000);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r).toMatchObject({ done: false, status: "running" });
  });

  test("max_jobs limits the running jobs", async () => {
    const m = manager({ maxJobs: 2 });
    const first = started(m, "sleep 30");
    started(m, "sleep 30");
    expect(m.start("echo no")).toEqual({ ok: false, error: expect.stringContaining("Maximum background jobs") as unknown as string });
    await m.kill(first);
    expect(m.start("echo yes").ok).toBe(true);
  });

  test("kill ends the grandchildren of `cmd &` too", async () => {
    const m = manager();
    const id = started(m, `sleep 30 & ${writePid("$!", "child.pid")}; wait`);
    const pid = await pidFrom("child.pid");
    await m.kill(id);
    expect(await dies(pid)).toBe(true);
    expect(m.status(id)!.status).toBe("killed");
  });

  posixOnly("Windows has no process groups to leave")("kill reaches a child that left the job's process group", async () => {
    const m = manager();
    const cmd =
      process.platform === "darwin"
        ? "perl -MPOSIX=setsid -e 'POSIX::setsid(); exec @ARGV' -- sh -c 'echo $$ > lone.pid; sleep 30' & wait"
        : "setsid sh -c 'echo $$ > lone.pid; sleep 30' & wait";
    const id = started(m, cmd);
    const pid = await pidFrom("lone.pid");
    await m.kill(id);
    expect(await dies(pid)).toBe(true);
  });

  test("closeAll reaps what an exited job left running", async () => {
    const m = manager();
    const id = started(m, `sleep 30 >/dev/null 2>&1 & ${writePid("$!", "child.pid")}`);
    expect((await m.wait(id))!.done).toBe(true);
    const pid = await pidFrom("child.pid");
    expect(isPidAlive(pid)).toBe(true);
    await m.closeAll();
    expect(await dies(pid)).toBe(true);
  });

  test("a job is on the forced-exit kill list, by default the process-wide one", async () => {
    const before = liveBashGroups.size;
    const m = manager();
    started(m, "sleep 30");
    expect(liveBashGroups.size).toBe(before + 1);
    await m.closeAll();
    expect(liveBashGroups.size).toBe(before);

    const groups = createLiveGroups();
    const own = manager({ liveGroups: groups });
    const id = started(own, `${writePid("$$", "job.pid")}; sleep 30`);
    const pid = await pidFrom("job.pid");
    groups.killAll(); // what the exit handler does
    expect(await dies(pid)).toBe(true);
    expect((await own.wait(id))!.done).toBe(true);
  });

  test("only the last 20 finished jobs are kept, and a dropped one says so", async () => {
    const m = manager();
    for (let i = 1; i <= 23; i++) await m.wait(started(m, `echo n${i}`));
    expect(m.list().map((j) => j.id)).toEqual(Array.from({ length: 20 }, (_, i) => `job-${i + 4}`));
    const tool = createJobTool(m);
    const run = async (params: unknown) => textOf(await tool.execute("c", params, new AbortController().signal, () => {}));
    for (const action of ["status", "output", "wait", "kill"]) {
      expect(await run({ action, id: "job-1" })).toBe("job-1 finished and was dropped: only the last 20 finished jobs are kept.");
    }
    expect(await run({ action: "status", id: "job-99" })).toBe("Unknown job id: job-99");
    expect(await run({ action: "list" })).toContain("(3 older finished jobs were dropped: only the last 20 are kept.)");
    expect(await run({ action: "output", id: "job-23" })).toContain("n23");
  }, 30_000);

  test("a job being waited for is not dropped, however many end before it", async () => {
    const m = manager();
    const slow = started(m, "while [ ! -e go ]; do sleep 0.05; done; echo late");
    const waiting = m.wait(slow, undefined, 30_000);
    for (let i = 0; i < 22; i++) await m.wait(started(m, "true"));
    expect(m.status(slow)?.status).toBe("running");
    writeFileSync(join(tmp.dir, "go"), "");
    expect(await waiting).toMatchObject({ done: true, output: "late\n" });
    expect(m.list()).toHaveLength(20);
    expect(m.status(slow)?.status).toBe("exited");
  }, 30_000);

  posixOnly("Windows has no process groups")("a finished job that left a process running is kept, so that it can still be ended", async () => {
    const m = manager();
    const id = started(m, `sleep 30 >/dev/null 2>&1 & ${writePid("$!", "left.pid")}`);
    await m.wait(id);
    const pid = await pidFrom("left.pid");
    for (let i = 0; i < 22; i++) await m.wait(started(m, "true"));
    expect(m.status(id)).toBeDefined();
    expect(await m.kill(id)).toBe(true);
    expect(await dies(pid)).toBe(true);
  }, 30_000);

  test("a finished job leaves the kill list, and a closed manager starts nothing", async () => {
    const groups = createLiveGroups();
    const m = manager({ liveGroups: groups });
    await m.wait(started(m, "echo done"));
    expect(groups.size).toBe(0);
    await m.closeAll();
    expect(m.start("echo late").ok).toBe(false);
  });
});

describe("bash background parameter (default off)", () => {
  test("off: the schema has no `background` and there is no job tool", () => {
    const tools = createTools({ cwd: tmp.dir, outputsDir });
    expect(propsOf(byName(tools, "bash"))).toEqual(["command", "timeout_s"]);
    expect(tools.some((t) => t.name === "job")).toBe(false);
    // `promote_on_timeout` alone brings the job tool, but not the parameter.
    const promote = createTools({ cwd: tmp.dir, outputsDir, bash: { jobManager: manager(), promoteOnTimeout: true } });
    expect(propsOf(byName(promote, "bash"))).toEqual(["command", "timeout_s"]);
    expect(promote.some((t) => t.name === "job")).toBe(true);
  });

  test("off: asking for a background job is refused, and nothing runs", async () => {
    const r = await bash({ jobManager: manager() }).execute("c", { command: "echo x > ran.txt", background: true });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Background bash jobs are disabled");
    await sleep(100);
    expect(existsSync(join(tmp.dir, "ran.txt"))).toBe(false);
  });

  test("on: the schema offers it and the job runs", async () => {
    const m = manager();
    const tool = bash({ jobManager: m, background: true });
    expect(propsOf(tool)).toEqual(["command", "timeout_s", "background"]);
    const r = await tool.execute("c", { command: "echo from-job", background: true });
    expect(r.details).toMatchObject({ jobId: "job-1" });
    await m.wait("job-1");
    expect(m.output("job-1")).toContain("from-job");
  });
});

describe("background jobs and the sandbox", () => {
  posixOnly("Windows has no bubblewrap")("a job runs under the same wrapper as foreground bash", async () => {
    const fake = await makeFakeBwrap(tmp.dir);
    const m = manager();
    const tool = bash({
      jobManager: m,
      background: true,
      sandbox: { kind: "bwrap", policy: { writable: [tmp.dir], masked: [], network: false } },
      baseEnv: { PATH: `${fake.bin}:${process.env.PATH}` },
    });
    await tool.execute("c", { command: "echo sandboxed-job", background: true });
    await m.wait("job-1");
    expect(m.output("job-1")).toContain("sandboxed-job");
    const calls = await fake.calls();
    expect(calls).toContain("--unshare-net");
    expect(calls).toContain(`--bind ${tmp.dir} ${tmp.dir}`);
    expect(calls).toContain("echo sandboxed-job");
  });

  test("`require` without a sandbox refuses a job and runs nothing", async () => {
    const m = manager();
    const r = await bash({ jobManager: m, background: true, sandbox: { refused: "OS sandbox required" } }).execute("c", {
      command: "echo x > ran.txt",
      background: true,
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("OS sandbox required");
    expect(m.list()).toEqual([]);
    expect(existsSync(join(tmp.dir, "ran.txt"))).toBe(false);
  });
});

describe("promote_on_timeout", () => {
  test("keeps the spill file and the live output, then continues as a job", async () => {
    const m = manager();
    const updates: string[] = [];
    const r = await bash({ jobManager: m, promoteOnTimeout: true }).execute(
      "slow",
      { command: "echo before; sleep 2; echo after", timeout_s: 1 },
      undefined,
      (u) => updates.push((u as { output: string }).output),
    );
    const details = r.details as BashDetails;
    expect(r.isError).toBeUndefined();
    expect(details).toMatchObject({ promoted: true, timedOut: true, jobId: "job-1", outputPath: join(outputsDir, "slow.txt") });
    expect(textOf(r)).toContain("before");
    expect(textOf(r)).toContain("promoted to background job job-1");
    expect(textOf(r)).toContain(details.outputPath);
    expect(updates.join("")).toContain("before");
    const done = await m.wait("job-1", undefined, 10_000);
    expect(done).toMatchObject({ done: true, status: "exited", exitCode: 0 });
    expect(done!.output).toContain("before");
    expect(done!.output).toContain("after");
    await sleep(200);
    expect(await readFile(details.outputPath, "utf8")).toBe("before\nafter\n");
  });

  test("a command that ends in time behaves exactly like foreground bash", async () => {
    const m = manager();
    const r = await bash({ jobManager: m, promoteOnTimeout: true, condense: false }).execute("fast", { command: "seq 1 5000" });
    const details = r.details as BashDetails;
    expect(details).toMatchObject({ truncated: true, exitCode: 0, outputPath: join(outputsDir, "fast.txt") });
    expect(textOf(r)).toContain("lines truncated; full output:");
    expect((await readFile(details.outputPath, "utf8")).trimEnd().split("\n")).toHaveLength(5000);
    expect(m.list()).toEqual([]);
  });

  posixOnly("Windows has no bubblewrap")("a sandboxed command is promoted too", async () => {
    const fake = await makeFakeBwrap(tmp.dir);
    const m = manager();
    const r = await bash({
      jobManager: m,
      promoteOnTimeout: true,
      sandbox: { kind: "bwrap", policy: { writable: [tmp.dir], masked: [], network: true } },
      baseEnv: { PATH: `${fake.bin}:${process.env.PATH}` },
    }).execute("c", { command: "sleep 2", timeout_s: 1 });
    expect(r.details).toMatchObject({ promoted: true });
    expect(await fake.calls()).toContain("sleep 2");
  });

  test("with no free job slot the command is killed as before", async () => {
    const m = manager({ maxJobs: 1 });
    started(m, "sleep 30");
    const r = await bash({ jobManager: m, promoteOnTimeout: true }).execute("c", { command: "sleep 30", timeout_s: 1 });
    expect(r.details).toMatchObject({ timedOut: true });
    expect(textOf(r)).toContain("killed after 1s timeout");
  }, 15_000);
});

describe("the agent shell marker", () => {
  test("foreground commands and jobs carry KARSA_AGENT_SHELL", async () => {
    const m = manager();
    const tool = bash({ jobManager: m, background: true });
    expect(textOf(await tool.execute("c", { command: 'echo "[$KARSA_AGENT_SHELL]"' }))).toContain("[1]");
    await tool.execute("d", { command: 'echo "[$KARSA_AGENT_SHELL]"', background: true });
    await m.wait("job-1");
    expect(m.output("job-1")).toContain("[1]");
  });
});
