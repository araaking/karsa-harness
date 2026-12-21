import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore, hashContent } from "../../src/core/file-state";
import { createReadTool } from "../../src/tools/read";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

describe("read", () => {
  test("returns raw text without line numbers", async () => {
    await writeFile(join(tmp.dir, "a.txt"), "hello\nworld\n");
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: join(tmp.dir, "a.txt") });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toBe("hello\nworld");
  });

  test("relative path resolves against cwd", async () => {
    await mkdir(join(tmp.dir, "sub"));
    await writeFile(join(tmp.dir, "sub", "b.txt"), "rel");
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "sub/b.txt" });
    expect(textOf(r)).toBe("rel");
  });

  test("offset and limit", async () => {
    await writeFile(join(tmp.dir, "n.txt"), numbered(100));
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "n.txt", offset: 10, limit: 3 });
    expect(textOf(r)).toBe("line 10\nline 11\nline 12\n[showing lines 10-12 of 100; use offset/limit to read more]");
  });

  test("caps at 2000 lines with a continuation note", async () => {
    await writeFile(join(tmp.dir, "big.txt"), numbered(2500));
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "big.txt" });
    const t = textOf(r);
    expect(t).toContain("line 2000\n");
    expect(t).not.toContain("line 2001");
    expect(t.endsWith("[showing lines 1-2000 of 2500; use offset/limit to read more]")).toBe(true);
  });

  test("caps at 50 KB", async () => {
    await writeFile(join(tmp.dir, "wide.txt"), ("x".repeat(99) + "\n").repeat(1000));
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "wide.txt" });
    expect(textOf(r)).toMatch(/\[showing lines 1-\d+ of 1000; use offset\/limit to read more\]$/);
    expect(Buffer.byteLength(textOf(r))).toBeLessThan(51 * 1024 + 100);
  });

  test("binary file is rejected", async () => {
    await writeFile(join(tmp.dir, "bin.dat"), Buffer.from([1, 2, 0, 3, 4]));
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "bin.dat" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("binary");
  });

  test("directory and missing file give clear errors", async () => {
    const tool = createReadTool({ cwd: tmp.dir });
    const dir = await tool.execute("1", { path: "." });
    expect(dir.isError).toBe(true);
    expect(textOf(dir)).toContain("directory");
    const missing = await tool.execute("2", { path: "nope.txt" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("not found");
  });

  test("offset past the end is an error", async () => {
    await writeFile(join(tmp.dir, "s.txt"), "a\nb\n");
    const r = await createReadTool({ cwd: tmp.dir }).execute("1", { path: "s.txt", offset: 5 });
    expect(r.isError).toBe(true);
  });

  test("invalid parameters", async () => {
    const tool = createReadTool({ cwd: tmp.dir });
    for (const bad of [{}, { path: 5 }, { path: "a", offset: 0 }, { path: "a", limit: "x" }, null, "str"]) {
      const r = await tool.execute("1", bad);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Invalid parameters for read");
    }
  });

  test("describe", () => {
    const tool = createReadTool({ cwd: tmp.dir });
    const d = tool.describe!({ path: "x/../y.txt" });
    expect(d.action).toBe("read");
    expect(d.resource).toBe(join(tmp.dir, "y.txt"));
    expect(d.summary).toContain(d.resource);
  });

  test("P1-6: a read cut by the caps spills the whole file to outputs/<callId>.txt and names it", async () => {
    await writeFile(join(tmp.dir, "big.txt"), numbered(2500));
    const outputsDir = join(tmp.dir, "outputs");
    const r = await createReadTool({ cwd: tmp.dir, outputsDir }).execute("call/1", { path: "big.txt" });
    const spill = join(outputsDir, "call_1.txt");
    expect(textOf(r)).toContain(`full file: ${spill}`);
    expect(r.details).toMatchObject({ truncated: true, outputPath: spill });
    expect(await readFile(spill, "utf8")).toBe(numbered(2500));
  });

  test("P1-6: no spill for a complete read or a caller-chosen limit", async () => {
    await writeFile(join(tmp.dir, "s.txt"), numbered(100));
    const outputsDir = join(tmp.dir, "outputs");
    const tool = createReadTool({ cwd: tmp.dir, outputsDir });
    await tool.execute("a", { path: "s.txt" });
    const r = await tool.execute("b", { path: "s.txt", offset: 10, limit: 3 });
    expect(textOf(r)).not.toContain("full file");
    expect(await readdir(tmp.dir)).not.toContain("outputs");
  });

  test("P1-5: read records the file in the store", async () => {
    const fileState = createFileStateStore();
    await writeFile(join(tmp.dir, "r.txt"), "abc\n");
    const p = join(tmp.dir, "r.txt");
    expect(fileState.check(p, { mtimeMs: 0, size: 0, hash: hashContent("abc\n") })).toBe("unread");
    await createReadTool({ cwd: tmp.dir, fileState }).execute("1", { path: "r.txt" });
    expect(fileState.check(p, { mtimeMs: 0, size: 0, hash: hashContent("abc\n") })).toBe("fresh");
    expect(fileState.check(p, { mtimeMs: 0, size: 0, hash: hashContent("abd\n") })).toBe("stale");
  });
});
