import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import {
  CHECKPOINT_LIMITS,
  checkWorkspaceSize,
  createCheckpointStore,
  listCheckpoints,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "../../src/cli/checkpoints";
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
    // no changes -> no new checkpoint
    expect(await takeCheckpoint(store, "prompt 1 again")).toBeUndefined();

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
    const { deleteCheckpoints } = await import("../../src/cli/checkpoints");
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

  test("a workspace over the file limit is skipped fast, rejects once, then stays disabled silently", async () => {
    const cwd = join(tmp.dir, "big");
    await mkdir(cwd, { recursive: true });
    for (let i = 0; i < 30; i++) await writeFile(join(cwd, `f${i}.txt`), "");
    const store = createCheckpointStore(tmp.dir, "big1", cwd);
    store.limits = { maxFiles: 10 };

    const verdict = await checkWorkspaceSize(store);
    expect(verdict.ok).toBe(false);

    const t0 = Date.now();
    await expect(takeCheckpoint(store, "prompt 1")).rejects.toThrow(/too large|more than 10 files/);
    expect(Date.now() - t0).toBeLessThan(2000);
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
    const tree = gitOut(store, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean).sort();
    expect(tree).toEqual([".env.example", "app.txt"]);
    // an older shadow repo (created before the exclude list existed) gets the list on first use
  }, 60_000);

  test("a stale index.lock is removed before the next checkpoint", async () => {
    const cwd = join(tmp.dir, "lock");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "1");
    const store = createCheckpointStore(tmp.dir, "lock1", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "a.txt"), "2");
    const lock = join(store.gitDir, "index.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    expect(await takeCheckpoint(store, "prompt 2")).toBeDefined();
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  test("a fresh index.lock (another git running) is left alone", async () => {
    const cwd = join(tmp.dir, "lock2");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "1");
    const store = createCheckpointStore(tmp.dir, "lock2", cwd);
    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "a.txt"), "2");
    const lock = join(store.gitDir, "index.lock");
    await writeFile(lock, "");
    await expect(takeCheckpoint(store, "prompt 2")).rejects.toThrow();
    expect(existsSync(lock)).toBe(true);
  }, 60_000);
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
    expect(await takeCheckpoint(store, "prompt 3")).toBeUndefined(); // read-only prompt: no change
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
    const { readdir } = await import("node:fs/promises");
    const ids = await readdir(join(sb.home, "checkpoints"));
    expect(ids).toHaveLength(1);
    const store = createCheckpointStore(sb.home, ids[0]!, sb.cwd);
    const labels = (await listCheckpoints(store)).map((c) => c.label).filter((l) => l.startsWith("prompt"));
    expect(labels).toEqual(["prompt 2", "prompt 1"]);
  }, 60_000);
});
