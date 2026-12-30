// Safe `/undo` and `/rewind files` (F1-17 / F2-02 / F2-03): a user edit is never reverted and a user file
// is never deleted, whatever happened to the snapshots. Real git, temp folders only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { createCheckpointStore, diffWorkspace, listCheckpoints, takeCheckpoint } from "../../src/cli/store/checkpoints";
import { pruneCheckpoints } from "../../src/cli/store/checkpoint-retention";
import { createCheckpointController, type CheckpointController } from "../../src/cli/session/session-checkpoints";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
let cwd: string;
beforeEach(async () => {
  tmp = await makeTmp();
  cwd = join(tmp.dir, "proj");
  await mkdir(cwd, { recursive: true });
});
afterEach(async () => {
  await tmp.cleanup();
});

const put = async (files: Record<string, string>): Promise<void> => {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(cwd, name, ".."), { recursive: true });
    await writeFile(join(cwd, name), text);
  }
};
const read = (name: string) => readFile(join(cwd, name), "utf8");
const has = (name: string) => existsSync(join(cwd, name));

const controller = (sessionId = "s", env?: Record<string, string | undefined>): CheckpointController =>
  createCheckpointController({ home: tmp.dir, sessionId, cwd, onWarning: () => {}, ...(env ? { env } : {}) });

/** One prompt: the start snapshot, `work` (the agent's changes), the end snapshot. */
async function turn(c: CheckpointController, work: () => Promise<unknown>): Promise<void> {
  await c.onPromptStart();
  await c.list();
  await work();
  await c.onTurnEnd();
  await c.list();
}

/** A file written after the end of a turn must have a later timestamp than the turn's end. */
const later = () => new Promise((r) => setTimeout(r, 30));

describe("safe /undo never reverts the user (F1-17 / BUG-28)", () => {
  test("agent edits a, user edits b: /undo restores only a", async () => {
    await put({ "a.txt": "a0\n", "b.txt": "b0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "agent\n", "new.txt": "agent\n" }));
    await put({ "b.txt": "user\n", "mine.txt": "user\n" });
    const r = await c.undo({ mode: "safe" });
    expect(r.restoredFiles).toEqual(["a.txt"]);
    expect(r.removedFiles).toEqual(["new.txt"]);
    expect(await read("a.txt")).toBe("a0\n");
    expect(await read("b.txt")).toBe("user\n");
    expect(await read("mine.txt")).toBe("user\n");
    expect(has("new.txt")).toBe(false);
  }, 60_000);

  test("a user edit after the turn is a conflict; force overwrites it", async () => {
    await put({ "a.txt": "a0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "agent\n" }));
    await put({ "a.txt": "user\n" });
    const r = await c.undo({ mode: "safe" });
    expect(r.applied).toBe(false);
    expect(r.conflicts).toEqual(["a.txt"]);
    expect(await read("a.txt")).toBe("user\n");
    const forced = await c.undo({ mode: "force" });
    expect(forced.restoredFiles).toEqual(["a.txt"]);
    expect(await read("a.txt")).toBe("a0\n");
  }, 60_000);

  test("after a partial undo, /undo force overwrites the conflicts of the same prompt, not of an older one", async () => {
    await put({ "a.txt": "a0\n", "b.txt": "b0\n", "old.txt": "0\n" });
    const c = controller();
    await turn(c, () => put({ "old.txt": "1\n" }));
    await turn(c, () => put({ "a.txt": "agent\n", "b.txt": "agent\n" }));
    await put({ "b.txt": "user\n" });
    const partial = await c.undo({ mode: "safe" });
    expect(partial.restoredFiles).toEqual(["a.txt"]);
    expect(partial.conflicts).toEqual(["b.txt"]);
    const forced = await c.undo({ mode: "force" });
    expect(forced.label).toBe("prompt 2");
    expect(forced.restoredFiles).toEqual(["b.txt"]);
    expect(await read("b.txt")).toBe("b0\n");
    expect(await read("old.txt")).toBe("1\n");
  }, 60_000);

  test("closing right after a turn does not drop the queued end snapshot", async () => {
    await put({ "a.txt": "a0\n", "mine.txt": "m0\n" });
    const c = controller();
    await c.onPromptStart();
    await c.onTurnEnd();
    await c.settle();
    const store = createCheckpointStore(tmp.dir, "s", cwd);
    expect((await listCheckpoints(store)).map((x) => x.label)).toEqual(["after prompt 1", "prompt 1"]);
    await later();
    await put({ "mine.txt": "edited by user\n", "new-by-user.txt": "precious\n" });
    const r = await controller().undo({ mode: "safe" }).catch((e: Error) => e);
    expect(await read("mine.txt")).toBe("edited by user\n");
    expect(has("new-by-user.txt")).toBe(true);
    expect((r as Error).message).toContain("no earlier checkpoint");
  }, 60_000);

  test("without an end snapshot (crash) safe and force refuse with a clear message; /undo all still works", async () => {
    await put({ "a.txt": "a0\n", "mine.txt": "m0\n" });
    const c = controller();
    await c.onPromptStart();
    await c.list();
    await put({ "a.txt": "agent\n" }); // the process dies here: no end snapshot
    await put({ "mine.txt": "user\n", "new-by-user.txt": "precious\n" });
    const resumed = controller();
    for (const opts of [{ mode: "safe" as const }, { mode: "force" as const }, { mode: "safe" as const, preview: true }]) {
      await expect(resumed.undo(opts)).rejects.toThrow(/no end-of-turn snapshot.*\/undo all/s);
    }
    expect(await read("a.txt")).toBe("agent\n");
    expect(await read("mine.txt")).toBe("user\n");
    expect(has("new-by-user.txt")).toBe(true);
    await resumed.undo({ mode: "all" });
    expect(await read("a.txt")).toBe("a0\n");
  }, 60_000);

  test("a crashed read-only prompt needs no end snapshot: the older turn is undone", async () => {
    await put({ "a.txt": "a0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "agent\n" }));
    await c.onPromptStart(); // prompt 2 only reads, and dies before its end snapshot
    await c.list();
    const r = await controller().undo({ mode: "safe" });
    expect(r.label).toBe("prompt 1");
    expect(await read("a.txt")).toBe("a0\n");
  }, 60_000);

  test("a file left out of 'before' for its size is never removed", async () => {
    await put({ "data.csv": "row,1\n".repeat(600_000) }); // ~3.4 MB, over max_untracked_mb
    const c = controller();
    await turn(c, () => put({ "data.csv": "row,1\n", "made.txt": "x\n" }));
    for (const mode of ["safe", "all"] as const) {
      const preview = await c.undo({ mode, preview: true });
      expect(preview.removedFiles).toEqual(["made.txt"]);
      expect(preview.keptFiles).toEqual(["data.csv"]);
    }
    const r = await c.undo({ mode: "safe" });
    expect(r.removedFiles).toEqual(["made.txt"]);
    expect(r.keptFiles).toEqual(["data.csv"]);
    expect(await read("data.csv")).toBe("row,1\n");
  }, 60_000);

  test("a file ignored before the turn is never removed when the agent stops ignoring it", async () => {
    await put({ ".gitignore": "data/\n*.log\n", "data/only-copy.csv": "1,2\n", "debug.log": "x\n" });
    const c = controller();
    await turn(c, () => put({ ".gitignore": "nothing\n" }));
    for (const mode of ["safe", "all"] as const) {
      const preview = await c.undo({ mode, preview: true });
      expect(preview.removedFiles).toEqual([]);
      expect(preview.restoredFiles).toEqual([".gitignore"]);
    }
    await c.undo({ mode: "all" });
    expect(await read("data/only-copy.csv")).toBe("1,2\n");
    expect(await read("debug.log")).toBe("x\n");
  }, 60_000);

  test("files of a nested repository whose .git the agent removed are never removed", async () => {
    await put({ "lib/code.txt": "lib\n", "top.txt": "t\n" });
    spawnSync("git", ["-C", join(cwd, "lib"), "init", "-q"]);
    const c = controller();
    await turn(c, async () => {
      await rm(join(cwd, "lib", ".git"), { recursive: true, force: true });
      await put({ "top.txt": "agent\n" });
    });
    const r = await c.undo({ mode: "all" });
    expect(r.removedFiles).toEqual([]);
    expect(await read("lib/code.txt")).toBe("lib\n");
    expect(await read("top.txt")).toBe("t\n");
  }, 60_000);

  test("/undo all --preview lists exactly what /undo all changes", async () => {
    await put({ "a.txt": "v0\n", "u.txt": "v0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "agent\n" }));
    await put({ "u.txt": "user\n", "mine.txt": "user\n" });
    const preview = await c.undo({ mode: "all", preview: true });
    expect(await read("a.txt")).toBe("agent\n");
    const applied = await c.undo({ mode: "all" });
    expect(applied.restoredFiles).toEqual(preview.restoredFiles);
    expect(applied.removedFiles).toEqual(preview.removedFiles);
    expect(preview.restoredFiles).toEqual(["a.txt", "u.txt"]);
    expect(preview.removedFiles).toEqual(["mine.txt"]);
    expect(await read("u.txt")).toBe("v0\n");
    expect(has("mine.txt")).toBe(false);
  }, 60_000);

  test("a deleted folder and a file turned into a folder come back", async () => {
    await put({ "src/deep/x.ts": "x\n", "was-file": "f\n" });
    const c = controller();
    await turn(c, async () => {
      await rm(join(cwd, "src"), { recursive: true, force: true });
      await rm(join(cwd, "was-file"));
      await put({ "was-file/child.txt": "c\n" });
    });
    await c.undo({ mode: "safe" });
    expect(await read("src/deep/x.ts")).toBe("x\n");
    expect(await read("was-file")).toBe("f\n");
  }, 60_000);

  test("a path the agent deleted and the user made again is a conflict", async () => {
    await put({ "notes.txt": "n0\n" });
    const c = controller();
    await turn(c, async () => {
      await rm(join(cwd, "notes.txt"));
      await put({ ".gitignore": "notes.txt\n" });
    });
    await put({ "notes.txt": "user's new notes\n" });
    const r = await c.undo({ mode: "safe" });
    expect(r.conflicts).toEqual(["notes.txt"]);
    expect(await read("notes.txt")).toBe("user's new notes\n");
  }, 60_000);

  test.skipIf(process.platform === "win32")("edits made while the end snapshot runs are not agent changes", async () => {
    // A `git` that waits, once armed, before `add` until it is released.
    const bin = join(tmp.dir, "slow-git");
    await mkdir(bin);
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\ncase "$*" in *" add -A"*) if [ -f "${bin}/armed" ]; then : > "${bin}/waiting"; while [ ! -f "${bin}/release" ]; do sleep 0.02; done; fi ;; esac\nexec "${Bun.which("git")}" "$@"\n`,
    );
    await chmod(join(bin, "git"), 0o755);
    await put({ "a.txt": "a0\n", "u.txt": "u0\n", "gone.txt": "g\n" });
    const c = controller("s", { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` });
    await c.onPromptStart();
    await c.list();
    await put({ "a.txt": "agent\n" });
    await writeFile(join(bin, "armed"), "");
    await c.onTurnEnd();
    while (!existsSync(join(bin, "waiting"))) await later();
    await later();
    await put({ "u.txt": "user\n", "mine.txt": "user\n" });
    await rm(join(cwd, "gone.txt"));
    await writeFile(join(bin, "release"), "");
    await c.list();
    const r = await c.undo({ mode: "safe" });
    expect(r.restoredFiles).toEqual(["a.txt"]);
    expect(r.removedFiles).toEqual([]);
    expect(r.conflicts).toEqual(["gone.txt", "mine.txt", "u.txt"]);
    expect(await read("u.txt")).toBe("user\n");
    expect(await read("mine.txt")).toBe("user\n");
    expect(has("gone.txt")).toBe(false);
  }, 60_000);
});

describe("/rewind files over several turns (F2-03)", () => {
  test("two turns back restores both turns' changes", async () => {
    await put({ "a.txt": "v0\n", "b.txt": "v0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "turn1\n" }));
    await turn(c, () => put({ "a.txt": "turn2\n", "b.txt": "turn2\n", "c.txt": "new\n" }));
    const first = (await c.list()).find((x) => x.label === "prompt 1")!;
    const preview = await c.undo({ ref: first.ref, scope: "since", preview: true });
    expect(preview.restoredFiles).toEqual(["a.txt", "b.txt"]);
    expect(preview.removedFiles).toEqual(["c.txt"]);
    const r = await c.undo({ ref: first.ref, scope: "since" });
    expect(r.conflicts).toEqual([]);
    expect(await read("a.txt")).toBe("v0\n");
    expect(await read("b.txt")).toBe("v0\n");
    expect(has("c.txt")).toBe(false);
  }, 60_000);

  test("user edits between turns survive, and are conflicts where the agent wrote over them", async () => {
    await put({ "a.txt": "v0\n", "u.txt": "v0\n", "both.txt": "v0\n", "later.txt": "v0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "turn1\n", "both.txt": "turn1\n" }));
    await later();
    await put({ "u.txt": "user\n", "both.txt": "user\n", "later.txt": "user\n" });
    await turn(c, () => put({ "later.txt": "turn2\n" }));
    const first = (await c.list()).find((x) => x.label === "prompt 1")!;
    const r = await c.undo({ ref: first.ref, scope: "since" });
    expect(await read("a.txt")).toBe("v0\n");
    expect(await read("u.txt")).toBe("user\n"); // never touched by the agent
    expect(await read("later.txt")).toBe("user\n"); // back to what it was before the agent's first write
    expect(await read("both.txt")).toBe("user\n");
    expect(r.conflicts).toEqual(["both.txt"]);
  }, 60_000);

  test("a change made by /undo between turns is not mistaken for a user edit", async () => {
    await put({ "a.txt": "v0\n" });
    const c = controller();
    await turn(c, () => put({ "a.txt": "turn1\n" }));
    await turn(c, () => put({ "a.txt": "turn2\n" }));
    await c.undo({ mode: "safe" });
    await turn(c, () => put({ "a.txt": "turn3\n" }));
    const first = (await c.list()).find((x) => x.label === "prompt 1")!;
    const r = await c.undo({ ref: first.ref, scope: "since" });
    expect(r.conflicts).toEqual([]);
    expect(await read("a.txt")).toBe("v0\n");
  }, 60_000);
});

describe("checkpoints on every surface share one shadow repo (F2-02)", () => {
  test("two sessions in one worktree do not break each other", async () => {
    await put({ "a.txt": "a0\n", "b.txt": "b0\n" });
    const one = controller("one");
    const two = controller("two");
    await Promise.all([one.onPromptStart(), two.onPromptStart()]);
    await Promise.all([one.list(), two.list()]);
    await put({ "a.txt": "one\n" });
    await one.onTurnEnd();
    await one.list();
    await put({ "b.txt": "two\n" });
    await two.onTurnEnd();
    await two.list();
    expect((await one.list()).map((c) => c.label)).toEqual(["after prompt 1", "prompt 1"]);
    expect((await two.list()).map((c) => c.label)).toEqual(["after prompt 1", "prompt 1"]);
    const r = await one.undo({ mode: "safe" });
    expect(r.restoredFiles).toEqual(["a.txt"]);
    expect(await read("b.txt")).toBe("two\n");
    expect(await readdir(join(tmp.dir, "checkpoints"))).toHaveLength(1);
  }, 60_000);

  test("big untracked files and secrets stay out of the snapshot", async () => {
    await put({ "ok.txt": "ok\n", ".env": "KEY=1\n", "big.bin": "x".repeat(2 * 1024 * 1024 + 1) });
    const store = createCheckpointStore(tmp.dir, "big", cwd);
    await takeCheckpoint(store, "prompt 1");
    const tree = spawnSync("git", ["--git-dir", store.gitDir, "ls-tree", "-r", "--name-only", store.ref], { encoding: "utf8" }).stdout;
    expect(tree.trim().split("\n")).toEqual(["ok.txt"]);
  }, 60_000);

  test("a checkpoint repo of the old per-session layout can still be undone", async () => {
    await put({ "a.txt": "a0\n" });
    const legacyDir = join(tmp.dir, "checkpoints", "old1");
    await mkdir(legacyDir, { recursive: true });
    spawnSync("git", ["init", "-q", legacyDir]);
    const git = (...a: string[]) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "--git-dir", join(legacyDir, ".git"), "--work-tree", cwd, ...a]);
    git("add", "-A");
    git("commit", "-q", "-m", "prompt 1");
    await put({ "a.txt": "a1\n" });
    const c = controller("old1");
    await expect(c.undo({ mode: "safe" })).rejects.toThrow(/\/undo all/);
    await c.undo({ mode: "all" });
    expect(await read("a.txt")).toBe("a0\n");
    await turn(c, () => put({ "a.txt": "a2\n" }));
    expect((await c.undo({ mode: "safe" })).restoredFiles).toEqual(["a.txt"]);
  }, 60_000);

  test("checkpoints are off in $HOME and /", async () => {
    const warnings: string[] = [];
    const c = createCheckpointController({ home: tmp.dir, sessionId: "h", cwd, env: { HOME: cwd }, onWarning: (m) => warnings.push(m) });
    await c.onPromptStart();
    expect(await c.list()).toEqual([]);
    await expect(c.undo()).rejects.toThrow(/home directory/);
    expect(warnings.join(" ")).toContain("unavailable");
  }, 60_000);
});

// Windows needs a privilege for symlinks.
describe.skipIf(process.platform === "win32")("a folder that became a symlink out of the workspace (BUG-05)", () => {
  /** The agent changes `dir/a.txt` and adds `dir/new.txt`; then `dir` is moved out and linked to. */
  const moveOut = async (): Promise<{ c: CheckpointController; outside: string }> => {
    await put({ "dir/a.txt": "a0\n", "top.txt": "t0\n" });
    const c = controller();
    await turn(c, () => put({ "dir/a.txt": "agent\n", "dir/new.txt": "agent\n", "top.txt": "agent\n" }));
    const outside = join(tmp.dir, "outside");
    await rename(join(cwd, "dir"), outside);
    await symlink(outside, join(cwd, "dir"));
    return { c, outside };
  };

  test("/undo and /undo force name the files they could not reach and touch nothing outside", async () => {
    const { c, outside } = await moveOut();
    const safe = await c.undo({ mode: "safe" });
    expect(safe.restoredFiles).toEqual(["top.txt"]);
    expect(safe.conflicts).toEqual(["dir/a.txt", "dir/new.txt"]);
    const forced = await c.undo({ mode: "force" });
    expect(forced.restoredFiles).toEqual([]);
    expect(forced.removedFiles).toEqual([]);
    expect(forced.conflicts.sort()).toEqual(["dir/a.txt", "dir/new.txt"]);
    expect(forced.applied).toBe(false);
    expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("agent\n");
    expect(await readFile(join(outside, "new.txt"), "utf8")).toBe("agent\n");
  }, 60_000);

  test("/undo all does the same when the link itself is ignored, and restores the rest", async () => {
    const { c, outside } = await moveOut();
    await put({ ".gitignore": "dir\n" });
    const r = await c.undo({ mode: "all" });
    expect(r.restoredFiles).toEqual(["top.txt"]);
    expect(r.conflicts).toEqual(["dir/a.txt"]);
    expect(await read("top.txt")).toBe("t0\n");
    expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("agent\n");
  }, 60_000);

  test("/undo all takes the link away and restores the folder when the link is not ignored", async () => {
    const { c, outside } = await moveOut();
    const r = await c.undo({ mode: "all" });
    expect(r.conflicts).toEqual([]);
    expect((await lstat(join(cwd, "dir"))).isDirectory()).toBe(true);
    expect(await read("dir/a.txt")).toBe("a0\n");
    expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("agent\n");
  }, 60_000);
});

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? await folderBytes(p) : (await stat(p)).size;
  }
  return total;
}

/** Incompressible text, different for every seed. */
const noise = (seed: number, length = 1_500_000): string => {
  let x = seed;
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = 32 + ((x >>> 16) % 94);
  }
  return out.toString("latin1");
};

describe("the shared shadow repo is bounded (retention + gc)", () => {
  test("objects of a removed session are freed", async () => {
    await put({ "f.txt": noise(1) });
    const gone = createCheckpointStore(tmp.dir, "gone", cwd);
    await takeCheckpoint(gone, "prompt 1");
    await put({ "f.txt": noise(2) });
    const kept = createCheckpointStore(tmp.dir, "kept", cwd);
    await takeCheckpoint(kept, "prompt 1");
    const before = await folderBytes(gone.gitDir);
    expect(before).toBeGreaterThan(2_000_000);
    const old = new Date(Date.now() - 20 * 86_400_000);
    await utimes(join(gone.gitDir, "refs", "karsa", "s", "gone"), old, old);
    expect(await pruneCheckpoints(tmp.dir, "kept", Date.now(), { gcPrune: "now" })).toEqual(["gone"]);
    expect(await folderBytes(gone.gitDir)).toBeLessThan(before - 900_000);
    expect((await listCheckpoints(kept)).map((c) => c.label)).toEqual(["prompt 1"]);
    expect((await diffWorkspace(kept, kept.ref, 0)).files).toEqual([]);
  }, 60_000);

  test("deleting a session's checkpoints frees their space at the next prune", async () => {
    const { deleteCheckpoints } = await import("../../src/cli/store/checkpoints");
    await put({ "f.txt": noise(3) });
    const gone = createCheckpointStore(tmp.dir, "gone2", cwd);
    await takeCheckpoint(gone, "prompt 1");
    await put({ "f.txt": "small\n" });
    await takeCheckpoint(createCheckpointStore(tmp.dir, "kept2", cwd), "prompt 1");
    const before = await folderBytes(gone.gitDir);
    deleteCheckpoints(tmp.dir, "gone2");
    await pruneCheckpoints(tmp.dir, "kept2", Date.now(), { gcPrune: "now" });
    expect(await folderBytes(gone.gitDir)).toBeLessThan(before - 900_000);
  }, 60_000);
});
