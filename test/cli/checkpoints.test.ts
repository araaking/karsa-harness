import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import {
  CHECKPOINT_LIMITS,
  checkWorkspaceSize,
  createCheckpointStore,
  diffWorkspace,
  listCheckpoints,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "../../src/cli/store/checkpoints";
import { pruneCheckpoints } from "../../src/cli/store/checkpoint-retention";
import { createCheckpointController } from "../../src/cli/session/session-checkpoints";
import { sessionDir } from "../../src/config";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const read = (name: string) => readFile(join(tmp.dir, "proj", name), "utf8");
const exists = async (name: string): Promise<boolean> => {
  try {
    await read(name);
    return true;
  } catch {
    return false;
  }
};

describe("shadow-git checkpoints (real git)", () => {
  test("checkpoint, modify, restore: content back, new files gone, deleted files returned", async () => {
    const cwd = join(tmp.dir, "proj");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "v1\n");
    await writeFile(join(cwd, "gone.txt"), "keep me\n");
    const store = createCheckpointStore(tmp.dir, "sess1", cwd);

    const ref1 = await takeCheckpoint(store, "prompt 1");
    expect(ref1).toBeDefined();
    // the safety commit of a restore is skipped when nothing changed
    expect(await takeCheckpoint(store, "safety", { onlyIfChanged: true })).toBeUndefined();

    await writeFile(join(cwd, "a.txt"), "v2\n");
    await writeFile(join(cwd, "new.txt"), "brand new\n");
    const { rm } = await import("node:fs/promises");
    await rm(join(cwd, "gone.txt"));
    const ref2 = await takeCheckpoint(store, "prompt 2");
    expect(ref2).toBeDefined();

    const list = await listCheckpoints(store);
    expect(list.map((c) => c.label)).toEqual(["prompt 2", "prompt 1"]);
    const target = await undoTarget(store);
    expect(target?.label).toBe("prompt 1");

    // Uncheckpointed change pending: restore must safety-commit it first.
    await writeFile(join(cwd, "a.txt"), "v3-uncheckpointed\n");
    const restored = await restoreCheckpoint(store, list.at(-1)!);
    expect(restored.safetyRef).toBeDefined();
    expect(await read("a.txt")).toBe("v1\n");
    expect(await exists("new.txt")).toBe(false);
    expect(await read("gone.txt")).toBe("keep me\n");
  }, 60_000);

  test("2-prompt /undo target only undoes the last prompt, rejects '..' sessionId, and removes non-ASCII untracked files", async () => {
    const { mkdir } = await import("node:fs/promises");
    const { deleteCheckpoints } = await import("../../src/cli/store/checkpoints");
    const cwd = join(tmp.dir, "proj2");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "base.txt"), "0\n");

    const store = createCheckpointStore(tmp.dir, "../escape", cwd);
    expect(store.gitDir.startsWith(join(tmp.dir, "checkpoints"))).toBe(true);

    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "p1.txt"), "from p1\n");
    await takeCheckpoint(store, "prompt 2");
    await writeFile(join(cwd, "p1.txt"), "modified in p2\n");
    await writeFile(join(cwd, "café-new.txt"), "untracked\n");

    // Workspace is dirty relative to "prompt 2", so undoTarget picks "prompt 2" (undoing ONLY prompt 2).
    const target = await undoTarget(store);
    expect(target?.label).toBe("prompt 2");
    const res = await restoreCheckpoint(store, target!);
    expect(res.removedUntracked).toBe(1);
    expect(await readFile(join(cwd, "p1.txt"), "utf8")).toBe("from p1\n");
    expect(await readFile(join(cwd, "café-new.txt"), "utf8").catch(() => undefined)).toBeUndefined();

    // Linear history: subsequent undoTarget skips safety/prompt 2 and lands on "prompt 1" when clean?
    // Wait: let's confirm clean undoTarget skips current HEAD and deleteCheckpoints cleans up.
    deleteCheckpoints(tmp.dir, "../escape");
    const afterDelete = await listCheckpoints(store);
    expect(afterDelete).toEqual([]);
  }, 60_000);
});

const gitOut = (store: { gitDir: string }, ...args: string[]): string =>
  spawnSync("git", ["--git-dir", store.gitDir, ...args], { encoding: "utf8" }).stdout;

describe("checkpoint guard (BUG-11)", () => {
  test("CHECKPOINT_LIMITS has the documented defaults", () => {
    expect(CHECKPOINT_LIMITS.maxFiles).toBe(20_000);
    expect(CHECKPOINT_LIMITS.maxBytes).toBe(512 * 1024 * 1024);
    expect(CHECKPOINT_LIMITS.staleLockMs).toBe(15_000);
  });

  test("a workspace over the file limit is skipped, rejects once, then stays disabled silently", async () => {
    const cwd = join(tmp.dir, "big");
    await mkdir(cwd, { recursive: true });
    for (let i = 0; i < 30; i++) await writeFile(join(cwd, `f${i}.txt`), "");
    const store = createCheckpointStore(tmp.dir, "big1", cwd);
    store.limits = { maxFiles: 10 };

    const verdict = await checkWorkspaceSize(store);
    expect(verdict.ok).toBe(false);

    await expect(takeCheckpoint(store, "prompt 1")).rejects.toThrow(/too large|more than 10 files/);
    expect(store.disabled).toBeDefined();
    // Second attempt: no retry, no further throw, no repo content.
    expect(await takeCheckpoint(store, "prompt 2")).toBeUndefined();
    expect(await listCheckpoints(store)).toEqual([]);
  }, 60_000);

  test("a workspace over the byte limit is refused too", async () => {
    const cwd = join(tmp.dir, "fat");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "blob.bin"), "x".repeat(5000));
    const store = createCheckpointStore(tmp.dir, "fat1", cwd);
    store.limits = { maxBytes: 1000 };
    const verdict = await checkWorkspaceSize(store);
    expect(verdict.ok).toBe(false);
  }, 60_000);

  test("a small workspace passes the guard", async () => {
    const cwd = join(tmp.dir, "small");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "a");
    const store = createCheckpointStore(tmp.dir, "small1", cwd);
    expect((await checkWorkspaceSize(store)).ok).toBe(true);
  }, 60_000);

  test("secret files never reach the shadow repo", async () => {
    const cwd = join(tmp.dir, "sec");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "app.txt"), "ok\n");
    await writeFile(join(cwd, ".env"), "TOKEN=abc\n");
    await writeFile(join(cwd, ".env.local"), "TOKEN=abc\n");
    await writeFile(join(cwd, ".env.example"), "TOKEN=\n");
    await writeFile(join(cwd, "server.pem"), "pem\n");
    await writeFile(join(cwd, "id_rsa"), "key\n");
    await writeFile(join(cwd, "credentials.json"), "{}\n");
    const store = createCheckpointStore(tmp.dir, "sec1", cwd);
    expect(await takeCheckpoint(store, "prompt 1")).toBeDefined();
    // One shared repo per worktree (F2-02): a session's snapshots are on its own ref, not HEAD.
    const tree = gitOut(store, "ls-tree", "-r", "--name-only", store.ref).split("\n").filter(Boolean).sort();
    expect(tree).toEqual([".env.example", "app.txt"]);
    // an older shadow repo (created before the exclude list existed) gets the list on first use
  }, 60_000);

  // A shared repo stages into a temp index, so what a killed git can leave behind is the session's
  // ref lock; a legacy per-session repo still has its `index.lock`.
  const layouts = {
    "shared ref lock": async (cwd: string) => {
      const store = createCheckpointStore(tmp.dir, "lock1", cwd);
      await takeCheckpoint(store, "prompt 1");
      return { store, lock: join(store.gitDir, `${store.ref}.lock`) };
    },
    "legacy index.lock": async (cwd: string) => {
      spawnSync("git", ["init", "-q", join(tmp.dir, "checkpoints", "lock2")]);
      const store = createCheckpointStore(tmp.dir, "lock2", cwd);
      expect(store.legacy).toBe(true);
      await takeCheckpoint(store, "prompt 1");
      return { store, lock: join(store.gitDir, "index.lock") };
    },
  };

  for (const [name, setup] of Object.entries(layouts)) {
    test(`a stale lock is removed before the next checkpoint (${name})`, async () => {
      const cwd = join(tmp.dir, "lock");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "a.txt"), "1");
      const { store, lock } = await setup(cwd);
      await writeFile(join(cwd, "a.txt"), "2");
      await writeFile(lock, "");
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      expect(await takeCheckpoint(store, "prompt 2")).toBeDefined();
      expect(existsSync(lock)).toBe(false);
    }, 60_000);

    test(`a fresh lock (another git running) is left alone (${name})`, async () => {
      const cwd = join(tmp.dir, "lock");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, "a.txt"), "1");
      const { store, lock } = await setup(cwd);
      await writeFile(join(cwd, "a.txt"), "2");
      await writeFile(lock, "");
      await expect(takeCheckpoint(store, "prompt 2")).rejects.toThrow();
      expect(existsSync(lock)).toBe(true);
    }, 60_000);
  }
});

describe("repeated /undo walks back (BUG-35)", () => {
  test("v0 -> v1 -> v2, undo x3 gives v1, v0, then no earlier checkpoint", async () => {
    const cwd = join(tmp.dir, "walk");
    await mkdir(cwd, { recursive: true });
    const f = join(cwd, "a.txt");
    await writeFile(f, "v0\n");
    const store = createCheckpointStore(tmp.dir, "walk1", cwd);
    await takeCheckpoint(store, "prompt 1"); // before prompt 1: v0
    await writeFile(f, "v1\n"); // prompt 1 edits
    await takeCheckpoint(store, "prompt 2"); // before prompt 2: v1
    await writeFile(f, "v2\n"); // prompt 2 edits

    const t1 = await undoTarget(store);
    expect(t1?.label).toBe("prompt 2");
    await restoreCheckpoint(store, t1!);
    expect(await readFile(f, "utf8")).toBe("v1\n");

    const t2 = await undoTarget(store);
    expect(t2?.label).toBe("prompt 1");
    await restoreCheckpoint(store, t2!);
    expect(await readFile(f, "utf8")).toBe("v0\n");

    expect(await undoTarget(store)).toBeUndefined();
    expect(await readFile(f, "utf8")).toBe("v0\n");
  }, 60_000);

  test("a new prompt after an undo is undone before the older ones", async () => {
    const cwd = join(tmp.dir, "walk2");
    await mkdir(cwd, { recursive: true });
    const f = join(cwd, "a.txt");
    await writeFile(f, "v0\n");
    const store = createCheckpointStore(tmp.dir, "walk2", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(f, "v1\n");
    await takeCheckpoint(store, "prompt 2");
    await writeFile(f, "v2\n");
    await restoreCheckpoint(store, (await undoTarget(store))!); // back to v1
    // new prompt 3 starts clean (== v1, no checkpoint), edits to v3
    await takeCheckpoint(store, "prompt 3");
    await writeFile(f, "v3\n");
    const t = await undoTarget(store);
    await restoreCheckpoint(store, t!);
    expect(await readFile(f, "utf8")).toBe("v1\n");
    const t2 = await undoTarget(store);
    expect(t2?.label).toBe("prompt 1");
  }, 60_000);

  test("a read-only prompt between does not shift the target", async () => {
    const cwd = join(tmp.dir, "walk3");
    await mkdir(cwd, { recursive: true });
    const f = join(cwd, "a.txt");
    await writeFile(f, "v0\n");
    const store = createCheckpointStore(tmp.dir, "walk3", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(f, "v1\n");
    await takeCheckpoint(store, "prompt 2");
    await writeFile(f, "v2\n");
    await restoreCheckpoint(store, (await undoTarget(store))!); // v1
    expect(await takeCheckpoint(store, "prompt 3")).toBeDefined(); // read-only prompt: committed, same content
    const t = await undoTarget(store);
    expect(t?.label).toBe("prompt 1");
  }, 60_000);
});

describe("/undo and gitignored files (BUG-43)", () => {
  test("restoreCheckpoint reports how many ignored paths were not restored", async () => {
    const cwd = join(tmp.dir, "ign");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, ".gitignore"), "build/\n*.log\n");
    await writeFile(join(cwd, "a.txt"), "v0\n");
    const store = createCheckpointStore(tmp.dir, "ign1", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "a.txt"), "v1\n");
    await mkdir(join(cwd, "build"), { recursive: true });
    await writeFile(join(cwd, "build", "out.js"), "x");
    await writeFile(join(cwd, "debug.log"), "x");
    await writeFile(join(cwd, ".env"), "SECRET=1\n");
    const res = await restoreCheckpoint(store, (await undoTarget(store))!);
    expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("v0\n");
    expect(res.ignoredNotRestored).toBe(3); // build/, debug.log, .env
    expect(existsSync(join(cwd, "build", "out.js"))).toBe(true);
  }, 60_000);

  test("a file that was ignored when it was made survives /undo of the .gitignore that ignored it", async () => {
    const cwd = join(tmp.dir, "ign2");
    await mkdir(join(cwd, "data"), { recursive: true });
    await writeFile(join(cwd, "a.txt"), "v0\n");
    const store = createCheckpointStore(tmp.dir, "ign2", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, ".gitignore"), "data/\n");
    await writeFile(join(cwd, "data", "only-copy.csv"), "1,2\n");
    await writeFile(join(cwd, "new.txt"), "x\n");
    await restoreCheckpoint(store, (await undoTarget(store))!);
    expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
    expect(existsSync(join(cwd, "new.txt"))).toBe(false);
    expect(await readFile(join(cwd, "data", "only-copy.csv"), "utf8")).toBe("1,2\n");
  }, 60_000);
});

const project = async (files: Record<string, string>): Promise<string> => {
  const cwd = join(tmp.dir, "proj");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(cwd, name, ".."), { recursive: true });
    await writeFile(join(cwd, name), text);
  }
  return cwd;
};
const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args], { encoding: "utf8" });
const shadowFiles = (gitDir: string): string[] =>
  spawnSync("git", ["--git-dir", gitDir, "log", "--all", "--name-only", "--format="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((l) => l !== "");

/** A nested repo whose filter, fsmonitor and hooks all leave a marker when git runs them. */
async function hostileRepo(dir: string, marker: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "code.txt"), "lib v1\n");
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c");
  git(dir, "config", "filter.x.clean", `sh -c 'touch "${marker}-filter"; cat'`);
  git(dir, "config", "core.fsmonitor", `sh -c 'touch "${marker}-fsmonitor"'`);
  await writeFile(join(dir, ".gitattributes"), "* filter=x\n");
  for (const hook of ["post-index-change", "pre-commit", "post-checkout"]) {
    await writeFile(join(dir, ".git", "hooks", hook), `#!/bin/sh\ntouch "${marker}-hook"\n`, { mode: 0o755 });
  }
  await writeFile(join(dir, "code.txt"), "lib v2, dirty\n");
}
const markers = (marker: string) => ["filter", "fsmonitor", "hook"].filter((m) => existsSync(`${marker}-${m}`));

describe("nested repositories", () => {
  test("git never runs inside them, on any prompt or undo, and they are reported", async () => {
    const cwd = await project({ "top.txt": "top v1\n" });
    const marker = join(tmp.dir, "ran");
    await hostileRepo(join(cwd, "vendor/lib"), marker);
    const store = createCheckpointStore(tmp.dir, "nested", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "top.txt"), "top v2\n");
    await takeCheckpoint(store, "prompt 2");
    // one that appears mid-session
    await hostileRepo(join(cwd, "late [1]"), marker);
    await writeFile(join(cwd, "top.txt"), "top v3\n");
    await takeCheckpoint(store, "prompt 3");
    await restoreCheckpoint(store, (await undoTarget(store))!);
    await takeCheckpoint(store, "prompt 4");
    expect(markers(marker)).toEqual([]);
    expect([...store.nested].sort()).toEqual(["late [1]", "vendor/lib"]);
    expect(shadowFiles(store.gitDir).filter((f) => f.startsWith("vendor") || f.startsWith("late"))).toEqual([]);
    expect(await read("top.txt")).toBe("top v2\n");
    expect(await read("vendor/lib/code.txt")).toBe("lib v2, dirty\n");
  }, 60_000);

  test("a gitlink stored by an earlier version is dropped before git can run inside it", async () => {
    const cwd = await project({ "top.txt": "top\n" });
    const marker = join(tmp.dir, "ran");
    await hostileRepo(join(cwd, "lib"), marker);
    const store = createCheckpointStore(tmp.dir, "old", cwd);
    await takeCheckpoint(store, "prompt 1");
    const head = git(join(cwd, "lib"), "rev-parse", "HEAD").stdout.trim();
    const shadow = (...a: string[]) => git(cwd, "--git-dir", store.gitDir, "--work-tree", cwd, ...a);
    shadow("symbolic-ref", "HEAD", store.ref);
    shadow("read-tree", store.ref);
    shadow("update-index", "--add", "--cacheinfo", `160000,${head},lib`);
    shadow("-c", "diff.ignoreSubmodules=all", "commit", "-q", "-m", "prompt 2");
    await writeFile(join(cwd, "top.txt"), "changed\n");
    await takeCheckpoint(store, "prompt 3");
    const withGitlink = (await listCheckpoints(store))[1]!;
    expect(withGitlink.label).toBe("prompt 2");
    await restoreCheckpoint(store, withGitlink);
    await takeCheckpoint(store, "prompt 4");
    expect(markers(marker)).toEqual([]);
    expect(await read("top.txt")).toBe("top\n");
  }, 60_000);

  test("chat warns once and names up to three", async () => {
    const sb = await makeSandbox();
    try {
      await writeTestConfig(sb);
      for (const name of ["a", "b", "c", "d"]) {
        await mkdir(join(sb.cwd, name), { recursive: true });
        await writeFile(join(sb.cwd, name, "f"), "x\n");
        git(join(sb.cwd, name), "init", "-q");
      }
      const write = toolCallTurn([{ id: "w1", name: "write", args: { path: "n.txt", content: "x" } }]);
      // A write waits for the snapshot, so the warning is out before chat ends.
      const h = makeHarness(sb, { turns: [write, textReply("one"), textReply("two")], stdin: scriptedStdin(["hi", "y", "again"]) });
      expect(await runCli(["chat"], h.deps)).toBe(0);
      const said = h.err.text() + h.out.text();
      expect(said.match(/nested git repositories: a, b, c \(and 1 more\)/g)?.length).toBe(1);
    } finally {
      await sb.cleanup();
    }
  }, 60_000);
});

describe("what is stored and restored", () => {
  test("/undo after two undos and a new prompt restores the state before that prompt", async () => {
    const cwd = await project({ "f.txt": "S0\n" });
    const f = join(cwd, "f.txt");
    const store = createCheckpointStore(tmp.dir, "walk", cwd);
    for (const [n, next] of [[1, "S1"], [2, "S2"], [3, "S3"]] as const) {
      await takeCheckpoint(store, `prompt ${n}`);
      await writeFile(f, `${next}\n`);
    }
    const undo = async () => {
      await restoreCheckpoint(store, (await undoTarget(store))!);
      return (await read("f.txt")).trim();
    };
    expect(await undo()).toBe("S2");
    expect(await undo()).toBe("S1");
    await takeCheckpoint(store, "prompt 4");
    await writeFile(f, "S4\n");
    expect(await undo()).toBe("S1");
  }, 60_000);

  test(".gitattributes and filters of the worktree never apply; CRLF survives /undo", async () => {
    const cwd = await project({ ".gitattributes": "* text=auto eol=lf filter=x\n", "w.txt": "line1\r\nline2\r\n" });
    const store = createCheckpointStore(tmp.dir, "crlf", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "w.txt"), "agent\n");
    await takeCheckpoint(store, "prompt 2");
    await restoreCheckpoint(store, (await listCheckpoints(store))[1]!);
    expect(await read("w.txt")).toBe("line1\r\nline2\r\n");
  }, 60_000);

  // Windows has no file names with a `*`.
  const GLOB_NAME = process.platform === "win32" ? "a [b].secret" : "a [b] *.secret";
  const SECRETS = ["prod.secret", "api.SECRET", "SERVER.PEM", ".ENV", "Credentials", "sub/Secrets.yaml", GLOB_NAME];

  test("every file isSecretPath names stays out of the shadow repo, and folders are private", async () => {
    const cwd = await project(Object.fromEntries([...SECRETS.map((s) => [s, "x\n"]), ["ok.txt", "ok\n"], [".env.example", "A=\n"]]));
    const store = createCheckpointStore(tmp.dir, "sec", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "late.Key"), "x\n");
    await takeCheckpoint(store, "prompt 2");
    expect(shadowFiles(store.gitDir).sort()).toEqual([".env.example", "ok.txt"]);
    if (process.platform !== "win32") {
      for (const dir of [join(tmp.dir, "checkpoints"), join(store.gitDir, "..")]) {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
      }
    }
  }, 60_000);

  test("a secret captured by an earlier version keeps its current content through /undo", async () => {
    const cwd = await project({ "prod.secret": "old\n", "f.txt": "1\n" });
    const store = createCheckpointStore(tmp.dir, "oldsec", cwd);
    await takeCheckpoint(store, "prompt 1");
    const shadow = (...a: string[]) => git(cwd, "--git-dir", store.gitDir, "--work-tree", cwd, ...a);
    shadow("symbolic-ref", "HEAD", store.ref);
    shadow("read-tree", store.ref);
    shadow("add", "-f", "prod.secret");
    shadow("commit", "-q", "-m", "prompt 2");
    await writeFile(join(cwd, "prod.secret"), "current\n");
    await writeFile(join(cwd, "f.txt"), "2\n");
    await restoreCheckpoint(store, (await listCheckpoints(store))[0]!);
    expect(await read("prod.secret")).toBe("current\n");
    expect(await read("f.txt")).toBe("1\n");
  }, 60_000);

  test("waiting for a pending checkpoint ends when the run is aborted", async () => {
    const cwd = await project({ "f.txt": "1\n" });
    const controller = createCheckpointController({ home: tmp.dir, sessionId: "abort", cwd, onWarning: () => {} });
    let asked = 0;
    const gate = controller.wrapGate(async () => (asked++, { decision: "allow", source: "rule" }), new Set());
    const abort = new AbortController();
    await controller.onPromptStart();
    abort.abort();
    const decision = await gate({ id: "1", name: "bash", args: {} }, abort.signal);
    expect(decision.decision).toBe("deny");
    expect(asked).toBe(0);
    await controller.list(); // let the snapshot finish before the folder is removed
  }, 60_000);

  test("closing waits for the snapshot that is still being written", async () => {
    const cwd = join(tmp.dir, "proj");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "a");
    const controller = createCheckpointController({ home: tmp.dir, sessionId: "settle", cwd, onWarning: () => {} });
    await controller.onPromptStart();
    await controller.settle();
    const store = createCheckpointStore(tmp.dir, "settle", cwd);
    expect((await listCheckpoints(store)).map((c) => c.label)).toEqual(["prompt 1"]);

    let counted = false;
    void diffWorkspace(store, store.ref, 0).then(() => (counted = true));
    await controller.settle();
    expect(counted).toBe(true);

    let listed = false;
    void listCheckpoints(store).then(() => (listed = true));
    await controller.settle();
    expect(listed).toBe(true);
  }, 60_000);
});

describe("retention", () => {
  const repo = async (id: string, daysOld: number) => {
    const dir = join(tmp.dir, "checkpoints", id);
    await mkdir(join(dir, ".git"), { recursive: true });
    const when = new Date(Date.now() - daysOld * 86_400_000);
    await utimes(join(dir, ".git"), when, when);
    await utimes(dir, when, when);
  };

  test("old and surplus repos go; the running and live sessions stay; nothing outside is touched", async () => {
    await repo("current", 40);
    await repo("live", 40);
    await repo("dead", 40);
    await repo("old", 15);
    for (let i = 0; i < 22; i++) await repo(`new${String(i).padStart(2, "0")}`, 1 + i / 100);
    for (const [id, pid] of [["live", process.pid], ["dead", 999_999_999]] as const) {
      const dir = sessionDir(tmp.dir, "/x", id, 0);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "session.jsonl.lock"), `${pid}\n`);
    }
    await mkdir(join(tmp.dir, "elsewhere"), { recursive: true });
    await symlink(join(tmp.dir, "elsewhere"), join(tmp.dir, "checkpoints", "link"));
    const removed = await pruneCheckpoints(tmp.dir, "current");
    const left = (await readdir(join(tmp.dir, "checkpoints"))).sort();
    expect(removed.sort()).toEqual(["dead", "new20", "new21", "old"]);
    expect(left).toContain("current");
    expect(left).toContain("live");
    expect(left).toContain("link");
    expect(existsSync(join(tmp.dir, "elsewhere"))).toBe(true);
  });
});

describe("chat /undo integration", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("a write in chat is undone by /undo to the pre-prompt state", async () => {
    await writeFile(join(sb.cwd, "note.txt"), "original\n");
    const h = makeHarness(sb, {
      turns: [
        // P1-5: an existing file is read before it is overwritten.
        toolCallTurn([{ id: "r1", name: "read", args: { path: "note.txt" } }]),
        toolCallTurn([{ id: "w1", name: "write", args: { path: "note.txt", content: "changed by agent\n" } }]),
        textReply("done"),
      ],
      stdin: scriptedStdin(["change the note", "/undo", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(await readFile(join(sb.cwd, "note.txt"), "utf8")).toBe("original\n");
    expect(h.out.text()).toContain("Undid to checkpoint");
  }, 60_000);

  test("/undo reports gitignored paths it cannot restore", async () => {
    await writeFile(join(sb.cwd, ".gitignore"), "build/\n");
    await writeFile(join(sb.cwd, "note.txt"), "original\n");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "r1", name: "read", args: { path: "note.txt" } }]),
        toolCallTurn([{ id: "w1", name: "write", args: { path: "note.txt", content: "changed\n" } }]),
        toolCallTurn([{ id: "w2", name: "write", args: { path: "build/out.js", content: "x\n" } }]),
        textReply("done"),
      ],
      stdin: scriptedStdin(["change it", "/undo", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(await readFile(join(sb.cwd, "note.txt"), "utf8")).toBe("original\n");
    expect(h.out.text() + h.err.text()).toMatch(/1 gitignored or secret path\(s\).*not restored/);
  }, 60_000);

  test("/undo twice walks back; the third says there is no earlier checkpoint", async () => {
    await writeFile(join(sb.cwd, "note.txt"), "v0\n");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "note.txt", content: "v1\n" } }]),
        textReply("one"),
        toolCallTurn([{ id: "w2", name: "write", args: { path: "note.txt", content: "v2\n" } }]),
        textReply("two"),
      ],
      stdin: scriptedStdin(["first", "second", "/undo", "/undo", "/undo", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(await readFile(join(sb.cwd, "note.txt"), "utf8")).toBe("v0\n");
    expect(h.out.text() + h.err.text()).toContain("no earlier checkpoint");
  }, 60_000);

  test("a resumed session numbers its checkpoints on from the stored ones", async () => {
    await writeFile(join(sb.cwd, "note.txt"), "v0\n");
    const h1 = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "r1", name: "read", args: { path: "note.txt" } }]),
        toolCallTurn([{ id: "w1", name: "write", args: { path: "note.txt", content: "v1\n" } }]),
        textReply("a"),
      ],
      stdin: scriptedStdin(["first", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h1.deps)).toBe(0);
    const h2 = makeHarness(sb, {
      // A resumed session starts with an empty file-state store: the model reads again first.
      turns: [
        toolCallTurn([{ id: "r2", name: "read", args: { path: "note.txt" } }]),
        toolCallTurn([{ id: "w2", name: "write", args: { path: "note.txt", content: "v2\n" } }]),
        textReply("b"),
      ],
      stdin: scriptedStdin(["second", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write", "--resume", "last"], h2.deps)).toBe(0);
    // The shadow repo folder is named after the worktree; the snapshots are on the session's ref.
    const { sessionFolder } = await import("./helpers");
    const sessionId = (await sessionFolder(sb)).split("_").at(-1)!;
    const store = createCheckpointStore(sb.home, sessionId, sb.cwd);
    const labels = (await listCheckpoints(store)).map((c) => c.label).filter((l) => l.startsWith("prompt"));
    expect(labels).toEqual(["prompt 2", "prompt 1"]);
  }, 60_000);
});
