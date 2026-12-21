import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore } from "../../src/core/file-state";
import { createReadTool } from "../../src/tools/read";
import { createWriteTool } from "../../src/tools/write";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

describe("write", () => {
  test("creates parent directories and reports created", async () => {
    const tool = createWriteTool({ cwd: tmp.dir });
    const r = await tool.execute("1", { path: "a/b/c.txt", content: "héllo" });
    expect(r.isError).toBeUndefined();
    expect(await readFile(join(tmp.dir, "a/b/c.txt"), "utf8")).toBe("héllo");
    expect(r.details).toEqual({
      path: join(tmp.dir, "a", "b", "c.txt"),
      bytes: 6,
      created: true,
      overwritten: false,
      diff: { path: join(tmp.dir, "a", "b", "c.txt"), newText: "héllo", truncated: false },
    });
  });

  test("overwrite is reported", async () => {
    const tool = createWriteTool({ cwd: tmp.dir });
    await tool.execute("1", { path: "f.txt", content: "one" });
    const r = await tool.execute("2", { path: "f.txt", content: "two!" });
    expect(await readFile(join(tmp.dir, "f.txt"), "utf8")).toBe("two!");
    expect(r.details).toMatchObject({ bytes: 4, created: false, overwritten: true });
    expect(textOf(r)).toContain("Overwrote");
  });

  test("writing onto a directory fails", async () => {
    await mkdir(join(tmp.dir, "d"));
    const r = await createWriteTool({ cwd: tmp.dir }).execute("1", { path: "d", content: "x" });
    expect(r.isError).toBe(true);
  });

  test("invalid parameters", async () => {
    const tool = createWriteTool({ cwd: tmp.dir });
    for (const bad of [{}, { path: "a" }, { content: "x" }, { path: "", content: "x" }, { path: "a", content: 1 }]) {
      const r = await tool.execute("1", bad);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Invalid parameters for write");
    }
  });

  test("describe", () => {
    const d = createWriteTool({ cwd: tmp.dir }).describe!({ path: "n.txt", content: "abc" });
    expect(d).toEqual({
      action: "write",
      resource: join(tmp.dir, "n.txt"),
      summary: `Write 3 bytes to ${join(tmp.dir, "n.txt")}`,
    });
  });

  test("BUG-21: overwrite is atomic: no temp file left, the file mode of the old file is kept", async () => {
    const p = join(tmp.dir, "m.txt");
    await writeFile(p, "old");
    if (process.platform !== "win32") await chmod(p, 0o640);
    const r = await createWriteTool({ cwd: tmp.dir }).execute("1", { path: "m.txt", content: "new" });
    expect(r.isError).toBeUndefined();
    expect(await readFile(p, "utf8")).toBe("new");
    expect((await readdir(tmp.dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    if (process.platform !== "win32") expect((await stat(p)).mode & 0o777).toBe(0o640);
  });

  test("a non-UTF-8 previous file is overwritten without a U+FFFD diff (no oldText)", async () => {
    await writeFile(join(tmp.dir, "l.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const r = await createWriteTool({ cwd: tmp.dir }).execute("1", { path: "l.txt", content: "cafe\n" });
    expect(r.isError).toBeUndefined();
    expect(await readFile(join(tmp.dir, "l.txt"), "utf8")).toBe("cafe\n");
    expect(JSON.stringify(r.details)).not.toContain("\uFFFD");
    expect((r.details as { diff?: unknown }).diff).toBeUndefined();
  });

  test("BUG-26: parallel writes to one path end with exactly one complete content", async () => {
    const tool = createWriteTool({ cwd: tmp.dir });
    const contents = Array.from({ length: 8 }, (_, i) => `content-${i}-`.repeat(2000));
    await Promise.all(contents.map((c, i) => tool.execute(String(i), { path: "race.txt", content: c })));
    expect(contents).toContain(await readFile(join(tmp.dir, "race.txt"), "utf8"));
    expect((await readdir(tmp.dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  describe("FileState CAS (P1-5)", () => {
    test("overwriting an existing file that was never read is refused; a new file is fine", async () => {
      const fileState = createFileStateStore();
      const tool = createWriteTool({ cwd: tmp.dir, fileState });
      await writeFile(join(tmp.dir, "e.txt"), "old");
      const r = await tool.execute("1", { path: "e.txt", content: "new" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("read it first");
      expect(await readFile(join(tmp.dir, "e.txt"), "utf8")).toBe("old");
      expect((await tool.execute("2", { path: "fresh.txt", content: "x" })).isError).toBeUndefined();
    });

    test("after reading it can be overwritten; own write stays fresh; external change is refused", async () => {
      const fileState = createFileStateStore();
      const tool = createWriteTool({ cwd: tmp.dir, fileState });
      const reader = createReadTool({ cwd: tmp.dir, fileState });
      await writeFile(join(tmp.dir, "e.txt"), "old");
      await reader.execute("1", { path: "e.txt" });
      expect((await tool.execute("2", { path: "e.txt", content: "new" })).isError).toBeUndefined();
      expect((await tool.execute("3", { path: "e.txt", content: "newer" })).isError).toBeUndefined();
      await writeFile(join(tmp.dir, "e.txt"), "someone else");
      const r = await tool.execute("4", { path: "e.txt", content: "mine" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("read it again");
      expect(await readFile(join(tmp.dir, "e.txt"), "utf8")).toBe("someone else");
    });

    test("the file the agent just created can be overwritten without a read", async () => {
      const fileState = createFileStateStore();
      const tool = createWriteTool({ cwd: tmp.dir, fileState });
      await tool.execute("1", { path: "c.txt", content: "a" });
      expect((await tool.execute("2", { path: "c.txt", content: "b" })).isError).toBeUndefined();
    });
  });
});
