import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile, decodeUtf8Strict, lockKey, withPathLock } from "../../src/core/fs-safe";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "karsa-fs-safe-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const isWin = process.platform === "win32";

describe("decodeUtf8Strict", () => {
  test("valid UTF-8 decodes; the BOM is reported and removed from the text", () => {
    expect(decodeUtf8Strict(Buffer.from("héllo ✓\n"))).toEqual({ ok: true, text: "héllo ✓\n", bom: false });
    expect(decodeUtf8Strict(Buffer.from("\uFEFFabc"))).toEqual({ ok: true, text: "abc", bom: true });
    expect(decodeUtf8Strict(new Uint8Array(0))).toEqual({ ok: true, text: "", bom: false });
  });

  test("invalid bytes (Latin-1 caf\\xe9) give a typed error, never U+FFFD", () => {
    const r = decodeUtf8Strict(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("not valid UTF-8");
  });
});

describe("atomicWriteFile", () => {
  const leftovers = async () => (await readdir(dir)).filter((n) => n.endsWith(".tmp"));

  test("creates and overwrites; leaves no temp file", async () => {
    const p = join(dir, "a.txt");
    await atomicWriteFile(p, "one");
    expect(await readFile(p, "utf8")).toBe("one");
    await atomicWriteFile(p, new Uint8Array([0xe9, 0x0a]));
    expect([...(await readFile(p))]).toEqual([0xe9, 0x0a]);
    expect(await leftovers()).toEqual([]);
  });

  test("a failing rename keeps the original file intact and removes the temp file", async () => {
    const p = join(dir, "keep.txt");
    await writeFile(p, "original");
    await expect(
      atomicWriteFile(p, "new content", {
        rename: async () => {
          throw Object.assign(new Error("boom"), { code: "EIO" });
        },
      }),
    ).rejects.toThrow("boom");
    expect(await readFile(p, "utf8")).toBe("original");
    expect(await leftovers()).toEqual([]);
  });

  test("a failure writing into a missing directory leaves nothing behind", async () => {
    await expect(atomicWriteFile(join(dir, "nope", "x.txt"), "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  test.skipIf(isWin)("the mode of the existing file is preserved (0640)", async () => {
    const p = join(dir, "m.txt");
    await writeFile(p, "x");
    await chmod(p, 0o640);
    await atomicWriteFile(p, "y");
    expect((await stat(p)).mode & 0o777).toBe(0o640);
    expect(await readFile(p, "utf8")).toBe("y");
  });

  test.skipIf(isWin)("a symlink target is written through, the link stays a link", async () => {
    const real = join(dir, "real.txt");
    const link = join(dir, "link.txt");
    await writeFile(real, "a");
    await symlink(real, link);
    await atomicWriteFile(link, "b");
    expect(await readFile(real, "utf8")).toBe("b");
    expect((await (await import("node:fs/promises")).lstat(link)).isSymbolicLink()).toBe(true);
  });

  test("on win32 a rename that fails with EPERM/EBUSY is retried a bounded number of times", async () => {
    const p = join(dir, "w.txt");
    let calls = 0;
    const { rename } = await import("node:fs/promises");
    await atomicWriteFile(p, "data", {
      platform: "win32",
      rename: async (a, b) => {
        calls++;
        if (calls < 3) throw Object.assign(new Error("busy"), { code: calls === 1 ? "EPERM" : "EBUSY" });
        await rename(a, b);
      },
    });
    expect(calls).toBe(3);
    expect(await readFile(p, "utf8")).toBe("data");

    let always = 0;
    await expect(
      atomicWriteFile(p, "nope", {
        platform: "win32",
        rename: async () => {
          always++;
          throw Object.assign(new Error("locked"), { code: "EACCES" });
        },
      }),
    ).rejects.toThrow("locked");
    expect(always).toBeGreaterThan(1);
    expect(always).toBeLessThanOrEqual(6);
    expect(await readFile(p, "utf8")).toBe("data");
    expect(await leftovers()).toEqual([]);
  });

  test("on POSIX a failing rename is NOT retried", async () => {
    const p = join(dir, "p.txt");
    let calls = 0;
    await expect(
      atomicWriteFile(p, "x", {
        platform: "linux",
        rename: async () => {
          calls++;
          throw Object.assign(new Error("perm"), { code: "EPERM" });
        },
      }),
    ).rejects.toThrow("perm");
    expect(calls).toBe(1);
  });
});

describe("withPathLock", () => {
  test("serializes critical sections on one path, runs different paths independently", async () => {
    const p = join(dir, "f");
    const order: string[] = [];
    const slow = withPathLock(p, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 40));
      order.push("a-end");
    });
    const second = withPathLock(p, async () => {
      order.push("b-start");
      order.push("b-end");
    });
    const other = withPathLock(join(dir, "g"), async () => {
      order.push("c");
    });
    await Promise.all([slow, second, other]);
    expect(order.indexOf("c")).toBeLessThan(order.indexOf("a-end"));
    expect(order.indexOf("b-start")).toBeGreaterThan(order.indexOf("a-end"));
  });

  test("a throwing section releases the lock and rethrows", async () => {
    const p = join(dir, "t");
    await expect(withPathLock(p, async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await withPathLock(p, async () => 7)).toBe(7);
  });

  test("returns the value of fn", async () => {
    expect(await withPathLock(join(dir, "v"), async () => "ok")).toBe("ok");
  });
});

describe("lockKey", () => {
  test("is absolute and normalised; a missing file resolves via its existing ancestor", async () => {
    await mkdir(join(dir, "sub"));
    expect(lockKey(join(dir, "sub", "..", "sub", "n.txt"), "linux")).toBe(lockKey(join(dir, "sub", "n.txt"), "linux"));
  });

  test.skipIf(isWin)("a symlinked path and its target share one key", async () => {
    const real = join(dir, "real.txt");
    await writeFile(real, "a");
    await symlink(real, join(dir, "l.txt"));
    expect(lockKey(join(dir, "l.txt"), "linux")).toBe(lockKey(real, "linux"));
  });

  test("win32 keys are case-insensitive, linux keys are not", () => {
    expect(lockKey("C:\\Foo\\Bar.txt", "win32")).toBe(lockKey("c:\\foo\\bar.TXT", "win32"));
    expect(lockKey("/tmp/karsa-x/Foo", "linux")).not.toBe(lockKey("/tmp/karsa-x/foo", "linux"));
  });
});
