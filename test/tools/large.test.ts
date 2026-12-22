import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore, hashContent } from "../../src/core/file-state";
import { matchEdit } from "../../src/tools/edit-match";
import { createReadTool } from "../../src/tools/read";
import { createGlobTool, createGrepTool } from "../../src/tools/search";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

describe("read in chunks (files over 1 MB)", () => {
  // Multi-byte characters everywhere, so some straddle a chunk boundary.
  const lines = Array.from({ length: 30_000 }, (_, i) => `${i + 1} é日🚀 ${"x".repeat(i % 80)}`);

  test("a slice has the right lines, the true total and the whole file's hash", async () => {
    const path = join(tmp.dir, "big.txt");
    await writeFile(path, `${lines.join("\n")}\n`);
    const fileState = createFileStateStore();
    const read = createReadTool({ cwd: tmp.dir, fileState });
    const r = await read.execute("r1", { path, offset: 20_000, limit: 3 });
    expect(textOf(r)).toBe(`${lines.slice(19_999, 20_002).join("\n")}\n[showing lines 20000-20002 of 30000; use offset/limit to read more]`);
    const s = await stat(path);
    expect(s.size).toBeGreaterThan(1024 * 1024);
    // "partial", not "stale": the hash is of the whole file, though three lines were shown.
    expect(fileState.check(path, { mtimeMs: 0, size: s.size, hash: hashContent(await readFile(path)) })).toBe("partial");
  });

  test("a huge single line is cut, a last line without newline counts, and the spill file is complete", async () => {
    const path = join(tmp.dir, "one.txt");
    const content = `${"a".repeat(2 * 1024 * 1024)}\nlast`;
    await writeFile(path, content);
    const read = createReadTool({ cwd: tmp.dir, outputsDir: join(tmp.dir, "out") });
    const r = await read.execute("r2", { path });
    expect(r.details).toMatchObject({ totalLines: 2, firstLine: 1, lastLine: 1, truncated: true });
    expect(textOf(r).indexOf("\n")).toBe(50 * 1024);
    expect(await readFile(join(tmp.dir, "out", "r2.txt"), "utf8")).toBe(content);
    expect(textOf(await read.execute("r3", { path, offset: 2 }))).toStartWith("last\n");
    expect((await read.execute("r4", { path, offset: 3 })).isError).toBe(true);
  });
});

describe("grep and glob filters", () => {
  test("include and size cap are applied in the walk; binary and secret files are skipped", async () => {
    await writeFile(join(tmp.dir, "a.ts"), "needle\n");
    await writeFile(join(tmp.dir, "b.md"), "needle\n");
    await writeFile(join(tmp.dir, "big.ts"), `needle\n${"x".repeat(1024 * 1024)}`);
    await writeFile(join(tmp.dir, "bin.ts"), "needle\0\n");
    await writeFile(join(tmp.dir, "late.ts"), `${"y".repeat(20_000)}\nneedle\n`);
    await writeFile(join(tmp.dir, "prod.env"), "needle\n");
    const grep = createGrepTool({ cwd: tmp.dir });
    const r = await grep.execute("g", { pattern: "needle", include: "*.{ts,env}" });
    expect(textOf(r)).toBe("a.ts:1: needle\nlate.ts:2: needle");
    const glob = createGlobTool({ cwd: tmp.dir });
    expect(textOf(await glob.execute("f", { pattern: "*.{md,env}" }))).toBe("b.md");
  });
});

describe("edit on a CRLF file", () => {
  test("offsets map back through every CRLF", () => {
    const content = "a\r\nb\nc\r\nd\r\ne\r\n";
    const [m] = matchEdit(content, "c\nd\n");
    expect(m).toMatchObject({ ok: true, tier: "lf", startLine: 3 });
    if (m?.ok) expect(content.slice(m.start, m.end)).toBe("c\r\nd\r\n");
  });
});
