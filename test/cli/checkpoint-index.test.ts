// The git index a session keeps between snapshots (PERF-01). This is undo data: whatever the kept index
// holds, a snapshot must store exactly what one made from an empty index stores. Real git, temp folders.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import {
  checkWorkspaceSize,
  createCheckpointStore,
  deleteCheckpoints,
  diffWorkspace,
  listCheckpoints,
  restoreCheckpoint,
  takeCheckpoint,
  type CheckpointStore,
} from "../../src/cli/store/checkpoints";
import { runGit } from "../../src/cli/store/checkpoint-git";
import { exclusive, resolveRef, stageWorktreeWith, withTempIndex, writeCommit, writeTree } from "../../src/cli/store/checkpoint-repo";
import { pruneCheckpoints } from "../../src/cli/store/checkpoint-retention";
import { fakeExecutable, pathEnv, removeFakeExecutables } from "../support/fake-program";
import { makeTmp } from "../tools/helpers";

const posix = process.platform !== "win32";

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
afterAll(removeFakeExecutables);

const put = async (name: string, text: string | Buffer): Promise<void> => {
  await mkdir(join(cwd, name, ".."), { recursive: true });
  await writeFile(join(cwd, name), text);
};
const open = (sessionId = "s"): CheckpointStore => createCheckpointStore(tmp.dir, sessionId, cwd);
const indexOf = (store: CheckpointStore): string => join(store.gitDir, "karsa-index", `${store.sessionId}.v1.index`);
const show = (store: CheckpointStore, ...args: string[]): string =>
  spawnSync("git", ["--git-dir", store.gitDir, ...args], { encoding: "utf8" }).stdout;
const stored = (store: CheckpointStore, name: string): string => show(store, "show", `${store.ref}:${name}`);
const storedNames = (store: CheckpointStore): string[] =>
  show(store, "ls-tree", "-r", "--name-only", store.ref).split("\n").filter(Boolean);

/** `ls-files --debug` of the index the next snapshot starts with, before anything is staged on it. */
const nextIndex = (store: CheckpointStore): Promise<string> =>
  exclusive(store, () => withTempIndex(store, store.ref, (opts) => runGit(store, ["ls-files", "--debug"], undefined, opts)));

const second = (): number => Math.floor(Date.now() / 1000);
/** Repeats `work` until one run of it fits in a single clock second (git compares whole seconds). */
async function inOneSecond(work: (attempt: number) => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const before = second();
    while (second() === before) await Bun.sleep(5);
    await Bun.sleep(20); // file timestamps lag a few ms behind the clock
    const start = second();
    await work(attempt);
    if (second() === start) return;
  }
  throw new Error("never fitted in one second");
}

describe("the kept index", () => {
  test("holds the stat data of the last snapshot, in a private folder, and nothing is left in karsa-tmp", async () => {
    await put("a.txt", "a\n");
    await put("dir/b.txt", "b\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await takeCheckpoint(store, "after prompt 1");
    const debug = await nextIndex(store);
    expect(debug).toContain("a.txt");
    expect(debug).toContain("dir/b.txt");
    expect([...debug.matchAll(/mtime: (\d+):/g)].map((m) => Number(m[1]) > 0)).toEqual([true, true]);
    expect([...debug.matchAll(/size: (\d+)/g)].map((m) => Number(m[1]))).toEqual([2, 2]);
    expect(existsSync(indexOf(store))).toBe(true);
    expect(await readdir(join(store.gitDir, "karsa-tmp"))).toEqual([]);
    if (posix) expect((await stat(join(store.gitDir, "karsa-index"))).mode & 0o777).toBe(0o700);
  }, 60_000);

  test("a file /diff staged and that then grew past the size limit is still not stored", async () => {
    await put("a.txt", "a\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("log.txt", "small\n");
    expect((await diffWorkspace(store, store.ref, 0)).files.map((f) => f.path)).toEqual(["log.txt"]);
    await put("log.txt", Buffer.alloc(2 * 1024 * 1024 + 1, "x"));
    await takeCheckpoint(store, "after prompt 1");
    expect(storedNames(store)).toEqual(["a.txt"]);
    expect([...store.oversized]).toEqual(["log.txt"]);
  }, 60_000);

  test("a file /diff staged and that is ignored since is not stored", async () => {
    await put("a.txt", "a\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("build/out.txt", "x\n");
    await diffWorkspace(store, store.ref, 0);
    await put(".gitignore", "build/\n");
    await takeCheckpoint(store, "after prompt 1");
    expect(storedNames(store)).toEqual([".gitignore", "a.txt"]);
  }, 60_000);

  test("a snapshot after a restore stores what the restore left, and later edits", async () => {
    await put("a.txt", "v0\n");
    await put("gone.txt", "g0\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("a.txt", "v1\n");
    await put("new.txt", "n1\n");
    await rm(join(cwd, "gone.txt"));
    await takeCheckpoint(store, "after prompt 1");
    await restoreCheckpoint(store, (await listCheckpoints(store)).at(-1)!);
    await takeCheckpoint(store, "prompt 2");
    expect(storedNames(store)).toEqual(["a.txt", "gone.txt"]);
    expect(stored(store, "a.txt")).toBe("v0\n");
    await put("a.txt", "v2\n");
    await takeCheckpoint(store, "after prompt 2");
    expect(stored(store, "a.txt")).toBe("v2\n");
    expect(stored(store, "gone.txt")).toBe("g0\n");
  }, 60_000);
});

describe("a change that git's stat check alone does not see", () => {
  test("same size, same second", async () => {
    const store = open();
    await inOneSecond(async (n) => {
      await put("f.txt", `a${n % 10}\n`);
      await takeCheckpoint(store, "prompt 1");
      await put("f.txt", `b${n % 10}\n`);
      await takeCheckpoint(store, "after prompt 1");
      expect(stored(store, "f.txt")).toBe(`b${n % 10}\n`);
    });
  }, 60_000);

  // The date lies in the past: git takes the file for unchanged once size, mtime and ctime agree.
  for (const [name, age] of [["a few seconds", 10], ["years", 700_000_000]] as const) {
    test(`same size, and an mtime set back to the one before (${name} old)`, async () => {
      const store = open();
      const dated = async (text: string): Promise<void> => {
        await put("f.txt", text);
        await utimes(join(cwd, "f.txt"), when, when);
      };
      const when = second() - age;
      await inOneSecond(async (n) => {
        await dated(`a${n % 10}\n`);
        await takeCheckpoint(store, "prompt 1");
        await dated(`b${n % 10}\n`);
        await takeCheckpoint(store, "after prompt 1");
        expect(stored(store, "f.txt")).toBe(`b${n % 10}\n`);
      });
    }, 60_000);
  }
});

describe("a change made while a snapshot runs, or that leaves the mtime alone", () => {
  test("between the hashing of the file and the writing of the index", async () => {
    const store = open();
    await put("f.txt", "0\n");
    await takeCheckpoint(store, "prompt 1");
    await inOneSecond(async (n) => {
      await put("f.txt", `a${n % 10}\n`);
      await exclusive(store, async () => {
        const parent = await resolveRef(store, store.ref);
        await withTempIndex(store, parent, async (opts) => {
          await stageWorktreeWith(store, opts);
          await writeCommit(store, await writeTree(store, opts), parent, "after prompt 1");
          await put("f.txt", "b0\n");
          // As if git had needed until the next second to write its index.
          await utimes(opts.indexFile!, second() + 1, second() + 1);
        });
      });
    });
    await Bun.sleep(1000);
    await takeCheckpoint(store, "prompt 2");
    expect(stored(store, "f.txt")).toBe("b0\n");
  }, 60_000);

  test.skipIf(!posix)("through a memory map: the mtime stays that of the first write", async () => {
    const store = open();
    await put("db.bin", "a".repeat(4096));
    const map = Bun.mmap(join(cwd, "db.bin"));
    map[0] = 0x62;
    await Bun.sleep(2100);
    await takeCheckpoint(store, "prompt 1");
    map[0] = 0x63;
    await takeCheckpoint(store, "after prompt 1");
    expect(stored(store, "db.bin")[0]).toBe("c");
  }, 60_000);
});

describe("a kept index that cannot be used", () => {
  const damage: Record<string, (good: Buffer) => Buffer> = {
    "not an index": () => Buffer.from("junk".repeat(20)),
    empty: () => Buffer.alloc(0),
    "cut short": (good) => good.subarray(0, Math.floor(good.length / 2)),
    // Git reads both of these without a complaint.
    "one wrong bit in a path": (good) => {
      const bad = Buffer.from(good);
      bad[bad.indexOf("a.txt")]! ^= 0x10; // q.txt, now out of order
      return bad;
    },
    "a file marked as never changing": (good) => {
      const bad = Buffer.from(good);
      bad[bad.indexOf("b.txt") - 2]! |= 0x80;
      return bad;
    },
  };
  for (const [name, breakIt] of Object.entries(damage)) {
    test(`is replaced: ${name}`, async () => {
      for (const f of ["a.txt", "b.txt", "c.txt"]) await put(f, "one\n");
      const store = open();
      await takeCheckpoint(store, "prompt 1");
      await writeFile(indexOf(store), breakIt(await readFile(indexOf(store))));
      await put("b.txt", "two\n");
      await put(".gitignore", "c.txt\n"); // stays stored, but only because the index lists it
      await takeCheckpoint(store, "after prompt 1");
      expect(storedNames(store)).toEqual([".gitignore", "a.txt", "b.txt", "c.txt"]);
      expect(stored(store, "b.txt")).toBe("two\n");
      // Sound again: the next snapshot starts from it.
      expect(await nextIndex(store)).not.toMatch(/mtime: 0:/);
    }, 60_000);
  }

  for (const [name, age] of [["stale", 60], ["fresh", 0]] as const) {
    test(`a ${name} index.lock next to it stops nothing`, async () => {
      await put("a.txt", "1\n");
      const store = open();
      await takeCheckpoint(store, "prompt 1");
      const lock = `${indexOf(store)}.lock`;
      await writeFile(lock, "");
      await utimes(lock, second() - age, second() - age);
      await put("a.txt", "2\n");
      await takeCheckpoint(store, "after prompt 1");
      await put("a.txt", "3\n");
      await takeCheckpoint(store, "prompt 2");
      expect(stored(store, "a.txt")).toBe("3\n");
      expect(await nextIndex(store)).not.toMatch(/mtime: 0:/);
    }, 60_000);
  }

  test("a snapshot that fails half-way leaves none, and the next one is complete", async () => {
    await put("a.txt", "1\n");
    await put("b.txt", "1\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("a.txt", "2\n");
    const failed = exclusive(store, () =>
      withTempIndex(store, store.ref, async (opts) => {
        await stageWorktreeWith(store, opts);
        await writeFile(`${opts.indexFile}.lock`, "half"); // what a killed git leaves
        throw new Error("killed");
      }),
    );
    await expect(failed).rejects.toThrow("killed");
    expect(existsSync(indexOf(store))).toBe(false);
    expect(await readdir(join(store.gitDir, "karsa-tmp"))).toEqual([]);
    await takeCheckpoint(store, "after prompt 1");
    expect(storedNames(store)).toEqual(["a.txt", "b.txt"]);
    expect(stored(store, "a.txt")).toBe("2\n");
  }, 60_000);

  test("a git that times out loses nothing", async () => {
    await put("a.txt", "1\n");
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("a.txt", "2\n");
    // One that hangs, not a tiny limit: a real git can end before any limit when this process is held up.
    const git = fakeExecutable(join(tmp.dir, "bin"), "git", join(import.meta.dir, "..", "support", "stuck-git.ts"));
    const stuck = open();
    stuck.env = { ...process.env, ...pathEnv(`${dirname(git)}${delimiter}${process.env.PATH}`), KARSA_TEST_GIT: Bun.which("git")! };
    stuck.limits = { gitTimeoutMs: 1000 };
    await expect(takeCheckpoint(stuck, "after prompt 1")).rejects.toThrow(/timed out/);
    await takeCheckpoint(store, "after prompt 1");
    expect((await listCheckpoints(store)).map((c) => c.label)).toEqual(["after prompt 1", "prompt 1"]);
    expect(stored(store, "a.txt")).toBe("2\n");
  }, 60_000);
});

describe("sessions and their indexes", () => {
  test("two sessions on one shadow repo do not affect each other, also at the same time", async () => {
    await put("a.txt", "0\n");
    const one = open("one");
    const two = open("two");
    expect(one.gitDir).toBe(two.gitDir);
    await takeCheckpoint(one, "prompt 1");
    await put("only-two.txt", "x\n");
    await takeCheckpoint(two, "prompt 1");
    await rm(join(cwd, "only-two.txt"));
    await put("a.txt", "1\n");
    await Promise.all([takeCheckpoint(one, "after prompt 1"), takeCheckpoint(two, "after prompt 1"), diffWorkspace(one, one.ref, 0)]);
    expect(storedNames(one)).toEqual(["a.txt"]);
    expect(storedNames(two)).toEqual(["a.txt"]);
    expect([stored(one, "a.txt"), stored(two, "a.txt")]).toEqual(["1\n", "1\n"]);
    expect((await readdir(join(one.gitDir, "karsa-index"))).sort()).toEqual(["one.v1.index", "two.v1.index"]);
    // Losing one session's index is nothing to the other.
    await writeFile(indexOf(one), "junk");
    expect(await nextIndex(two)).not.toMatch(/mtime: 0:/);
  }, 60_000);

  test("checkWorkspaceSize next to a snapshot of the same session spoils neither", async () => {
    for (let i = 0; i < 20; i++) await put(`f${i}.txt`, `${i}\n`);
    const store = open();
    await takeCheckpoint(store, "prompt 1");
    await put("f0.txt", "changed\n");
    const [verdict, , again] = await Promise.all([
      checkWorkspaceSize(store),
      takeCheckpoint(store, "after prompt 1"),
      checkWorkspaceSize(store),
    ]);
    expect([verdict, again]).toEqual([{ ok: true }, { ok: true }]);
    expect(storedNames(store).length).toBe(20);
    expect(stored(store, "f0.txt")).toBe("changed\n");
  }, 60_000);

  test("the index goes with the session's checkpoints, by delete and by retention", async () => {
    await put("a.txt", "a\n");
    const [deleted, old, kept] = [open("deleted"), open("old"), open("kept")];
    for (const store of [deleted, old, kept]) await takeCheckpoint(store, "prompt 1");
    deleteCheckpoints(tmp.dir, "deleted");
    expect(existsSync(indexOf(deleted))).toBe(false);
    // Left by a session that has no snapshot (a `/diff` only).
    await writeFile(join(kept.gitDir, "karsa-index", "orphan.v1.index"), "x");
    const longAgo = new Date(Date.now() - 20 * 86_400_000);
    await utimes(join(old.gitDir, old.ref), longAgo, longAgo);
    expect(await pruneCheckpoints(tmp.dir, "kept")).toEqual(["old"]);
    expect(await readdir(join(kept.gitDir, "karsa-index"))).toEqual(["kept.v1.index"]);
  }, 60_000);
});

/** A small deterministic random source: a failing run can be repeated. */
function random(seed: number): (n: number) => number {
  let x = seed;
  return (n) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 16) % n;
  };
}

describe("equivalence with an index filled from nothing", () => {
  for (const seed of [1, 2, 3]) {
    test(`the same trees after random changes, diffs and restores (seed ${seed})`, async () => {
      const pick = random(seed);
      const names = ["a.txt", "b.txt", "d/c.txt", "d/e/f.txt", "g.log", "h.secret", ".env", "i j.txt"];
      const kept = open("kept");
      const fresh = open("fresh");
      // What every snapshot did before: the session has no index of its own.
      const forget = (): void => rmSync(indexOf(fresh), { force: true });
      kept.limits = fresh.limits = { maxUntrackedBytes: 100 };
      const oldDate = second() - 700_000_000;

      const change = async (): Promise<string> => {
        const name = names[pick(names.length)]!;
        const path = join(cwd, name);
        const what = pick(10);
        const text = `${pick(10)}\n`; // mostly the same size
        switch (what) {
          case 0:
            await rm(path, { recursive: true, force: true });
            break;
          case 1: // a folder where a file was, or the other way round
            await rm(path, { recursive: true, force: true });
            await put(`${name}/inner.txt`, text);
            break;
          case 2:
            await rm(path, { recursive: true, force: true });
            await put(name, "x".repeat(150)); // too large while untracked
            break;
          case 3:
            await put(".gitignore", ["*.log\n", "d/\n", "", "a.txt\n"][pick(4)]!);
            break;
          case 4:
            if (posix && existsSync(path) && statSync(path).isFile()) await chmod(path, pick(2) ? 0o755 : 0o644);
            break;
          case 5:
            if (!posix) break;
            await rm(path, { recursive: true, force: true });
            await mkdir(join(path, ".."), { recursive: true });
            await symlink(`t${pick(3)}`, path);
            break;
          case 6:
            if (existsSync(path)) await rename(path, join(cwd, `moved${pick(3)}`)).catch(() => {});
            break;
          default:
            await rm(path, { recursive: true, force: true });
            await put(name, text);
            if (what === 9) await utimes(path, oldDate, oldDate);
        }
        return `${what} ${name}`;
      };

      const log: string[] = [];
      for (let step = 0; step < 25; step++) {
        for (let i = pick(3); i >= 0; i--) {
          log.push(await change().catch((e: NodeJS.ErrnoException) => {
            // A parent of the path is a file now: this change does not apply.
            if (e.code === "ENOTDIR" || e.code === "EEXIST" || e.code === "EISDIR") return String(e.code);
            throw e;
          }));
        }
        forget();
        if (pick(3) === 0) {
          const files = (await diffWorkspace(kept, kept.ref, 0).catch(() => undefined))?.files;
          expect((await diffWorkspace(fresh, fresh.ref, 0).catch(() => undefined))?.files).toEqual(files as never);
          forget();
          log.push("diff");
          await change().catch(() => {});
        }
        await takeCheckpoint(kept, `prompt ${step}`);
        await takeCheckpoint(fresh, `prompt ${step}`);
        const [a, b] = [(await listCheckpoints(kept, 1))[0]!, (await listCheckpoints(fresh, 1))[0]!];
        if (a.tree !== b.tree) throw new Error(`step ${step} differs after ${log.join(", ")}\n${show(kept, "diff", "--raw", a.tree, b.tree)}`);
        if (pick(5) === 0) {
          const points = await listCheckpoints(kept);
          const done = await restoreCheckpoint(kept, points[pick(points.length)]!).then(() => true, () => false);
          log.push(done ? "restore" : "failed restore");
          // The restore ended with a snapshot; the other session takes the same one.
          forget();
          if (done) await takeCheckpoint(fresh, "undo");
        }
      }
    }, 120_000);
  }
});
