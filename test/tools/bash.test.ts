import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLiveGroups, liveBashGroups } from "../../src/shared/live-groups";
import { isPidAlive } from "../../src/shared/process-tree";
import { createBashTool, filterEnv, MAX_OUTPUT_FILE_BYTES, type BashDetails } from "../../src/tools/bash";
import { createJobManager, createTools } from "../../src/tools";
import { makeFakeBwrap } from "../support/fake-bwrap";
import { posixOnly } from "../support/platform";
import type { ToolResult } from "../../src/core";
import { byName, makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
let outputsDir: string;
beforeEach(async () => {
  tmp = await makeTmp();
  outputsDir = join(tmp.dir, "outputs");
});
afterEach(async () => {
  await tmp.cleanup();
});

function bash(extra: Partial<Parameters<typeof createBashTool>[0]> = {}) {
  return createBashTool({ cwd: tmp.dir, outputsDir, ...extra });
}
const details = (r: { details?: unknown }) => r.details as BashDetails;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until the process whose pid is in `file` is gone, so it can no longer write anything. */
async function waitForDeath(file: string): Promise<void> {
  const pid = Number(await readFile(file, "utf8"));
  expect(pid).toBeGreaterThan(1);
  const deadline = Date.now() + 3000;
  while (isPidAlive(pid) && Date.now() < deadline) await sleep(25);
  expect(isPidAlive(pid)).toBe(false);
}

describe("bash basics", () => {
  test("exit 0 gives output and the exit line", async () => {
    const r = await bash().execute("c1", { command: "echo hello" });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toMatch(/^hello\n\[exit 0, \d+(\.\d+)?s\]$/);
    expect(details(r)).toMatchObject({ exitCode: 0, truncated: false, timedOut: false });
    expect(details(r).outputPath).toBe(join(outputsDir, "c1.txt"));
    expect(await readFile(details(r).outputPath, "utf8")).toBe("hello\n");
  });

  test("non-zero exit is an error", async () => {
    const r = await bash().execute("c2", { command: "echo boom; exit 3" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/\[exit 3, \d+(\.\d+)?s\]$/);
    expect(details(r).exitCode).toBe(3);
  });

  test("stdout and stderr are both captured in arrival order", async () => {
    const r = await bash().execute("c3", { command: "echo out1; sleep 0.2; echo err1 >&2; sleep 0.2; echo out2" });
    const t = textOf(r);
    expect(t.indexOf("out1")).toBeLessThan(t.indexOf("err1"));
    expect(t.indexOf("err1")).toBeLessThan(t.indexOf("out2"));
  });

  test("runs in cwd", async () => {
    const r = await bash().execute("c4", { command: "pwd -W 2>/dev/null || pwd" });
    expect(textOf(r).toLowerCase()).toContain(tmp.dir.replace(/\\/g, "/").split("/").pop()!.toLowerCase());
  });

  test("quoting and backslashes reach the shell intact", async () => {
    const r = await bash().execute("c5", { command: String.raw`echo "a b" 'c d' \\ "q\"x" '$HOME'` });
    expect(textOf(r).split("\n")[0]).toBe(String.raw`a b c d \ q"x $HOME`);
  });

  test("the command variable does not leak, and quoting still survives", async () => {
    const r = await bash().execute("c5b", {
      command: String.raw`echo "${"$"}{KARSA_BASH_COMMAND:-unset}" "a b" \\ '$HOME'; env | grep -c KARSA_BASH_COMMAND`,
    });
    const first = textOf(r).split("\n")[0];
    expect(first).toBe(String.raw`unset a b \ $HOME`);
    expect(textOf(r).split("\n")[1]).toBe("0");
  });

  test("multi-line scripts work", async () => {
    const r = await bash().execute("c6", { command: "for i in 1 2 3; do\n  echo n$i\ndone" });
    expect(textOf(r)).toContain("n1\nn2\nn3\n");
  });

  test("non-ASCII output survives intact", async () => {
    const text = "Halo dunia: café, naïve, ñandú, Selamat pagi 🚀 日本語";
    const r = await bash().execute("c7", { command: `echo "${text}"` });
    expect(textOf(r).split("\n")[0]).toBe(text);
    expect(textOf(r)).not.toContain("�");
    expect(await readFile(details(r).outputPath, "utf8")).toBe(text + "\n");
  });

  test("multi-byte characters split across chunks are not corrupted", async () => {
    // Emit the bytes of "é🚀" one at a time with pauses so they arrive in separate chunks.
    const cmd = `printf '\\303'; sleep 0.2; printf '\\251'; sleep 0.2; printf '\\360\\237'; sleep 0.2; printf '\\232\\200\\n'`;
    const r = await bash().execute("c8", { command: cmd });
    expect(textOf(r).split("\n")[0]).toBe("é🚀");
  });
});

describe("bash truncation", () => {
  test("big output is cut in the middle, with marker, and the full file is on disk", async () => {
    const r = await bash({ condense: false }).execute("big", { command: "seq 1 6000" });
    const t = textOf(r);
    const lines = t.split("\n");
    expect(lines.length).toBeLessThanOrEqual(2000);
    expect(lines[0]).toBe("1");
    expect(lines[lines.length - 2]).toBe("6000");
    expect(lines[lines.length - 1]).toMatch(/^\[exit 0, /);
    const outputPath = details(r).outputPath;
    expect(t).toMatch(new RegExp(`\\[\\d+ lines truncated; full output: ${outputPath.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\]`));
    expect(details(r).truncated).toBe(true);
    const full = (await readFile(outputPath, "utf8")).trimEnd().split("\n");
    expect(full.length).toBe(6000);
    expect(full[2999]).toBe("3000");
  });

  test("byte limit applies too", async () => {
    const r = await bash({ condense: false }).execute("wide", { command: "for i in $(seq 1 300); do printf '%0600d\\n' $i; done" });
    expect(Buffer.byteLength(textOf(r))).toBeLessThanOrEqual(50 * 1024);
    expect(textOf(r)).toContain("lines truncated; full output:");
    expect(details(r).truncated).toBe(true);
  });

  test("output too large for memory sampling still truncates correctly", async () => {
    // ~3 MB: more than the in-memory samples, so the sampled path is used.
    const r = await bash({ condense: false }).execute("huge", { command: "seq 1 450000" });
    const t = textOf(r);
    expect(t.startsWith("1\n")).toBe(true);
    expect(t).toContain("450000\n[exit 0");
    const m = /\[(\d+) lines truncated;/.exec(t)!;
    const shown = t.split("\n").length - 2; // marker and exit line
    expect(Number(m[1]) + shown).toBe(450000);
  }, 30000);
});

describe("bash timeout and abort", () => {
  test("timeout kills the command and the grandchild it started", async () => {
    const marker = join(tmp.dir, "grandchild.txt").replace(/\\/g, "/");
    // The background subshell would create the marker after 4s if it survived.
    const pidFile = join(tmp.dir, "grandchild.pid").replace(/\\/g, "/");
    const cmd = `(sleep 4; echo alive > "${marker}") & echo $! > "${pidFile}"; sleep 60`;
    const r = await bash().execute("t1", { command: cmd, timeout_s: 1 });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("[killed after 1s timeout]");
    expect(details(r).timedOut).toBe(true);
    await waitForDeath(pidFile);
    expect(existsSync(join(tmp.dir, "grandchild.txt"))).toBe(false);
  }, 30000);

  test("control: without a timeout the same grandchild does write its marker", async () => {
    const marker = join(tmp.dir, "control.txt").replace(/\\/g, "/");
    const r = await bash().execute("t2", { command: `(sleep 1; echo alive > "${marker}") & wait` });
    expect(r.isError).toBeUndefined();
    expect(existsSync(join(tmp.dir, "control.txt"))).toBe(true);
  }, 30000);

  test("timeout_s is clamped to maxTimeoutS", async () => {
    const r = await bash({ timeoutS: 1, maxTimeoutS: 1 }).execute("t3", { command: "sleep 30", timeout_s: 500 });
    expect(textOf(r)).toContain("[killed after 1s timeout]");
  }, 30000);

  test("configured default timeout applies", async () => {
    const r = await bash({ timeoutS: 1 }).execute("t4", { command: "sleep 30" });
    expect(details(r).timedOut).toBe(true);
  }, 30000);

  test("abort signal interrupts and kills the process tree", async () => {
    const marker = join(tmp.dir, "abort.txt").replace(/\\/g, "/");
    const ac = new AbortController();
    const pidFile = join(tmp.dir, "abort.pid").replace(/\\/g, "/");
    const command = `(sleep 4; echo alive > "${marker}") & echo $! > "${pidFile}"; sleep 60`;
    const p = bash().execute("a1", { command, timeout_s: 100 }, ac.signal);
    setTimeout(() => ac.abort(), 700);
    const r = await p;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/\[interrupted\]$/);
    await waitForDeath(pidFile);
    expect(existsSync(join(tmp.dir, "abort.txt"))).toBe(false);
  }, 30000);

  test("an already aborted signal does not run the command", async () => {
    const ac = new AbortController();
    ac.abort();
    const marker = join(tmp.dir, "never.txt").replace(/\\/g, "/");
    const r = await bash().execute("a2", { command: `echo x > "${marker}"` }, ac.signal);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("[interrupted]");
    expect(existsSync(join(tmp.dir, "never.txt"))).toBe(false);
  });
});

describe("bash environment", () => {
  test("secret-looking variables are removed; ordinary ones pass", async () => {
    const baseEnv = { ...process.env, MY_API_KEY: "k1", DB_SECRET: "s1", gh_token: "t1", KARSA_PLAIN: "ok" };
    const r = await bash({ baseEnv }).execute("e1", {
      command: 'echo "key=[$MY_API_KEY] secret=[$DB_SECRET] token=[$gh_token] plain=[$KARSA_PLAIN]"',
    });
    expect(textOf(r).split("\n")[0]).toBe("key=[] secret=[] token=[] plain=[ok]");
  });

  test("envPassthrough keeps a listed variable", async () => {
    const baseEnv = { ...process.env, MY_API_KEY: "k1", OTHER_SECRET: "s1" };
    const r = await bash({ baseEnv, envPassthrough: ["MY_API_KEY"] }).execute("e2", {
      command: 'echo "key=[$MY_API_KEY] other=[$OTHER_SECRET]"',
    });
    expect(textOf(r).split("\n")[0]).toBe("key=[k1] other=[]");
  });

  test("filterEnv drops undefined values and is case-insensitive", () => {
    expect(filterEnv({ A: "1", B: undefined, My_Key: "x", Token2: "y", KEEP_ME: "z" }, ["keep_me"])).toEqual({
      A: "1",
      KEEP_ME: "z",
    });
  });
});

describe("bash progress and errors", () => {
  test("onUpdate receives throttled chunks", async () => {
    const updates: unknown[] = [];
    await bash().execute(
      "u1",
      { command: "for i in 1 2 3 4 5 6; do echo tick$i; sleep 0.2; done" },
      undefined,
      (p) => updates.push(p),
    );
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.length).toBeLessThanOrEqual(6);
    const joined = updates.map((u) => (u as { output: string }).output).join("");
    expect(joined).toContain("tick1");
    expect(joined).toContain("tick6");
  });

  test("an update holds at most the last 256 KB of what came since the one before", async () => {
    const updates: string[] = [];
    const r = await bash().execute("u2", { command: "seq 1 200000" }, undefined, (p) => updates.push((p as { output: string }).output));
    expect(Math.max(...updates.map((u) => u.length))).toBeLessThanOrEqual(256 * 1024);
    expect(updates.at(-1)!.endsWith("200000\n")).toBe(true);
    expect((await readFile(details(r).outputPath, "utf8")).endsWith(updates.at(-1)!)).toBe(true);
  }, 30_000);

  test("an impossible shell is reported clearly", async () => {
    const r = await bash({ shellPath: join(tmp.dir, "no-such-bash.exe") }).execute("s1", { command: "echo hi" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Configured shell not found");
  });

  test("invalid parameters", async () => {
    const tool = bash();
    for (const bad of [{}, { command: "" }, { command: 5 }, { command: "echo", timeout_s: 0 }, { command: "echo", timeout_s: 1.5 }, null]) {
      const r = await tool.execute("p1", bad);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Invalid parameters for bash");
    }
  });

  test("describe", () => {
    const d = bash().describe!({ command: "git status\n--short" });
    expect(d).toEqual({ action: "bash", resource: "git status\n--short", summary: "Run: git status --short", detail: "git status\n--short" });
    const long = bash().describe!({ command: "x".repeat(200) });
    expect(long.summary.length).toBeLessThan(100);
    expect(long.resource).toBe("x".repeat(200));
  });
});

describe("createTools", () => {
  test("returns read, write, edit, bash, grep, glob, ls, todo with schemas and describe", () => {
    const tools = createTools({ cwd: tmp.dir, outputsDir });
    expect(tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo"]);
    for (const t of tools) {
      expect(typeof t.description).toBe("string");
      expect((t.parameters as { type?: string }).type).toBe("object");
      expect(typeof t.describe).toBe("function");
    }
  });

  test("options reach the bash tool", async () => {
    const tools = createTools({
      cwd: tmp.dir,
      outputsDir,
      bash: { timeoutS: 1 },
      baseEnv: { ...process.env, ZZ_TOKEN: "no" },
    });
    const r = await byName(tools, "bash").execute("x1", { command: 'echo "[$ZZ_TOKEN]"' });
    expect(textOf(r).split("\n")[0]).toBe("[]");
  });
});

const posix = process.platform !== "win32";
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitDead(pid: number, ms = 4000): Promise<boolean> {
  const start = Date.now();
  while (alive(pid)) {
    if (Date.now() - start > ms) return false;
    await sleep(50);
  }
  return true;
}

describe("bash completion does not wait for background children", () => {
  test.skipIf(!posix)("`sleep 30 & echo hi` returns right away with exit 0", async () => {
    const groups = createLiveGroups();
    const started = Date.now();
    const r = await bash({ liveGroups: groups }).execute("bg1", { command: "sleep 30 & echo hi" });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toMatch(/^hi\n\[exit 0, /);
    expect(details(r).exitCode).toBe(0);
    groups.killAll();
  }, 15000);

  test.skipIf(!posix)("the background child stays alive and is killed with the registry", async () => {
    const groups = createLiveGroups();
    const r = await bash({ liveGroups: groups }).execute("bg2", { command: "sleep 30 & echo $!" });
    const pid = Number(textOf(r).split("\n")[0]);
    expect(pid).toBeGreaterThan(1);
    expect(alive(pid)).toBe(true);
    expect(groups.size).toBe(1);
    groups.killAll();
    expect(await waitDead(pid)).toBe(true);
    expect(groups.size).toBe(0);
  }, 15000);

  test.skipIf(!posix)("a group whose background child ends later is forgotten (no exit-time kill of a reused pid)", async () => {
    const groups = createLiveGroups();
    await bash({ liveGroups: groups }).execute("bg7", { command: "sleep 0.8 & echo hi" });
    expect(groups.size).toBe(1);
    const deadline = Date.now() + 5000;
    while (groups.size > 0 && Date.now() < deadline) await sleep(50);
    expect(groups.size).toBe(0);
  }, 15000);

  test.skipIf(!posix)("a per-session registry also registers in its parent, and its killAll ends only its own groups", async () => {
    const parent = createLiveGroups();
    const sessionA = createLiveGroups({ parent });
    const sessionB = createLiveGroups({ parent });
    const ra = await bash({ liveGroups: sessionA }).execute("pa", { command: "sleep 30 & echo $!" });
    const rb = await bash({ liveGroups: sessionB }).execute("pb", { command: "sleep 30 & echo $!" });
    const pidA = Number(textOf(ra).split("\n")[0]);
    const pidB = Number(textOf(rb).split("\n")[0]);
    expect(parent.size).toBe(2);
    sessionA.killAll();
    expect(await waitDead(pidA)).toBe(true);
    expect(alive(pidB)).toBe(true);
    expect(parent.size).toBe(1);
    parent.killAll();
    expect(await waitDead(pidB)).toBe(true);
  }, 15000);

  test.skipIf(!posix)("a group with no survivors is not kept in the registry", async () => {
    const groups = createLiveGroups();
    await bash({ liveGroups: groups }).execute("bg3", { command: "echo done" });
    expect(groups.size).toBe(0);
  });

  test.skipIf(!posix)("the process-wide registry is used by default and killAll works on it", async () => {
    const r = await bash().execute("bg4", { command: "sleep 30 & echo $!" });
    const pid = Number(textOf(r).split("\n")[0]);
    expect(alive(pid)).toBe(true);
    liveBashGroups.killAll();
    expect(await waitDead(pid)).toBe(true);
  }, 15000);

  test.skipIf(!posix)("a background child can keep writing to the inherited pipe without dying of a broken pipe", async () => {
    const groups = createLiveGroups();
    const marker = join(tmp.dir, "bg-survived.txt").replace(/\\/g, "/");
    const r = await bash({ liveGroups: groups }).execute("bg6", {
      command: `(sleep 1; echo noise; echo ok > "${marker}") & echo first`,
    });
    expect(textOf(r)).toContain("first");
    const deadline = Date.now() + 10_000;
    while (!existsSync(join(tmp.dir, "bg-survived.txt")) && Date.now() < deadline) await sleep(50);
    expect(existsSync(join(tmp.dir, "bg-survived.txt"))).toBe(true);
    groups.killAll();
  }, 15000);

  test("output that arrives after the shell exited is still collected", async () => {
    // Karsa waits a fixed, short time: a machine that is busy just then can miss it, but not every time.
    let text = "";
    for (let attempt = 0; attempt < 5 && !text.includes("late"); attempt++) {
      text = textOf(await bash().execute(`bg5-${attempt}`, { command: "(sleep 0.05; echo late) & echo first" }));
      expect(text).toContain("first");
    }
    expect(text).toContain("late");
  });
});

describe("bash output backpressure", () => {
  test.skipIf(!posix)("a runaway producer keeps memory bounded and the file at the cap", async () => {
    // In a process of its own: what other tests left on the heap would be measured too.
    const script = `
      const { createBashTool } = await import(${JSON.stringify(join(import.meta.dir, "../../src/tools/bash.ts"))});
      const before = process.memoryUsage().rss;
      let peak = before;
      const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
      const r = await createBashTool({ cwd: ${JSON.stringify(tmp.dir)}, outputsDir: ${JSON.stringify(tmp.dir)} }).execute("yes1", { command: "yes xxxxxxxx", timeout_s: 3 });
      clearInterval(watch);
      console.log(JSON.stringify({ r, grew: Math.max(peak, process.memoryUsage().rss) - before }));
      process.exit(0);
    `;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], { stdout: "pipe", stderr: "inherit" });
    const { r, grew } = JSON.parse(await new Response(child.stdout).text()) as { r: ToolResult; grew: number };
    expect(details(r).timedOut).toBe(true);
    expect(grew).toBeLessThan(250 * 1024 * 1024);
    const size = statSync(details(r).outputPath).size;
    expect(size).toBeLessThanOrEqual(MAX_OUTPUT_FILE_BYTES + 256);
    expect(size).toBeGreaterThan(1024 * 1024);
    const tail = (await readFile(details(r).outputPath, "utf8")).slice(-200);
    if (size > MAX_OUTPUT_FILE_BYTES) expect(tail).toContain("[output truncated on disk]");
    expect(textOf(r)).toContain("[killed after 3s timeout]");
  }, 30000);

  test.skipIf(!posix)("past the cap the marker is written once and the tool result still shows the end", async () => {
    // 70 MiB of lines, finite: the file stops at the cap, the in-memory tail keeps the last line.
    const r = await bash().execute("yes2", {
      command: "i=0; yes 0123456789abcdef0123456789abcdef | head -c 73400320; echo; echo THE-END",
      timeout_s: 60,
    });
    expect(details(r).exitCode).toBe(0);
    expect(textOf(r)).toContain("THE-END");
    const file = await readFile(details(r).outputPath, "utf8");
    expect(file.length).toBeLessThanOrEqual(MAX_OUTPUT_FILE_BYTES + 256);
    expect(file.split("[output truncated on disk]").length - 1).toBe(1);
  }, 90000);
});

describe("bash output file", () => {
  test.skipIf(!posix)("is private to the user (mode 0600)", async () => {
    const r = await bash().execute("mode1", { command: "echo secret-ish" });
    expect(statSync(details(r).outputPath).mode & 0o777).toBe(0o600);
  });
});

describe("bash environment, wider secret filter", () => {
  test("password, credential, auth, cookie and database url variables are removed", async () => {
    const baseEnv = {
      ...process.env,
      DB_PASSWORD: "p", PASSWD: "p2", GOOGLE_CREDENTIALS: "c", AUTH_HEADER: "a", COOKIE_JAR: "j",
      DATABASE_URL: "postgres://u:p@h/db", SSL_PRIVATE: "x", GIT_AUTHOR_NAME: "Ann", KARSA_PLAIN: "ok",
    };
    const r = await bash({ baseEnv }).execute("e3", {
      command: 'echo "[$DB_PASSWORD$PASSWD$GOOGLE_CREDENTIALS$AUTH_HEADER$COOKIE_JAR$DATABASE_URL$SSL_PRIVATE] $GIT_AUTHOR_NAME $KARSA_PLAIN"',
    });
    expect(textOf(r).split("\n")[0]).toBe("[] Ann ok");
  });
});

// F2-09: while a network stop is on, bash runs only if something can cut it off from the network.
describe("bash under a network stop", () => {
  const estop = () => ({ network: true });

  test("with no sandbox to cut it, nothing is started (foreground and background)", async () => {
    const jobs = createJobManager({ cwd: tmp.dir });
    const tool = bash({ estop, jobManager: jobs, background: true });
    for (const params of [{ command: "echo net > net.txt" }, { command: "echo net > net.txt", background: true }]) {
      const r = await tool.execute("c1", params);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Emergency stop (network)");
      expect(textOf(r)).toContain("bubblewrap");
      expect(textOf(r)).toContain("karsa estop resume");
    }
    expect(jobs.list()).toHaveLength(0);
    await jobs.closeAll();
    expect(existsSync(join(tmp.dir, "net.txt"))).toBe(false);
  });

  posixOnly("Windows has no bubblewrap")("with a launcher, it runs cut off from the network", async () => {
    const fake = await makeFakeBwrap(tmp.dir);
    const r = await bash({ estop, netIsolation: "bwrap", baseEnv: { PATH: `${fake.bin}:${process.env.PATH}` } }).execute("c1", {
      command: "echo ran",
    });
    expect(r.isError).toBeUndefined();
    expect(await fake.calls()).toContain("--unshare-net");
  });
});
