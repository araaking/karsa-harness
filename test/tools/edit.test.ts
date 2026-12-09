import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEditTool } from "../../src/tools/edit";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const read = (n: string) => readFile(join(tmp.dir, n), "utf8");

describe("edit", () => {
  test("unique match is replaced", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "one\ntwo\nthree\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "f.txt", oldText: "two", newText: "2" });
    expect(r.isError).toBeUndefined();
    expect(await read("f.txt")).toBe("one\n2\nthree\n");
    expect(r.details).toMatchObject({ startLine: 2, removedLines: 1, addedLines: 1, lineEnding: "lf" });
  });

  test("zero matches is an error that says so", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "one\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "f.txt", oldText: "zzz", newText: "y" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("0 matches");
    expect(await read("f.txt")).toBe("one\n");
  });

  test("multiple matches is an error that counts them", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "ab ab ab\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "f.txt", oldText: "ab", newText: "y" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("3 places");
    expect(await read("f.txt")).toBe("ab ab ab\n");
  });

  test("CRLF file matched with LF oldText, CRLF kept on write", async () => {
    await writeFile(join(tmp.dir, "w.txt"), "alpha\r\nbeta\r\ngamma\r\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "w.txt",
      oldText: "alpha\nbeta",
      newText: "ALPHA\nBETA\nNEW",
    });
    expect(r.isError).toBeUndefined();
    expect(await read("w.txt")).toBe("ALPHA\r\nBETA\r\nNEW\r\ngamma\r\n");
    expect(r.details).toMatchObject({ lineEnding: "crlf" });
  });

  test("single-line match in a CRLF file keeps CRLF for multi-line newText", async () => {
    await writeFile(join(tmp.dir, "w.txt"), "a\r\nb\r\nc\r\n");
    await createEditTool({ cwd: tmp.dir }).execute("1", { path: "w.txt", oldText: "b", newText: "b1\nb2" });
    expect(await read("w.txt")).toBe("a\r\nb1\r\nb2\r\nc\r\n");
  });

  test("LF file with CRLF oldText still matches and stays LF", async () => {
    await writeFile(join(tmp.dir, "l.txt"), "x\ny\nz\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "l.txt", oldText: "x\r\ny", newText: "q" });
    expect(r.isError).toBeUndefined();
    expect(await read("l.txt")).toBe("q\nz\n");
  });

  test("oldText equal to newText and empty oldText are refused", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "one\n");
    const tool = createEditTool({ cwd: tmp.dir });
    expect((await tool.execute("1", { path: "f.txt", oldText: "one", newText: "one" })).isError).toBe(true);
    const empty = await tool.execute("2", { path: "f.txt", oldText: "", newText: "x" });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain("empty");
  });

  test("missing file and directory", async () => {
    const tool = createEditTool({ cwd: tmp.dir });
    const m = await tool.execute("1", { path: "nope.txt", oldText: "a", newText: "b" });
    expect(m.isError).toBe(true);
    expect(textOf(m)).toContain("not found");
    const d = await tool.execute("2", { path: ".", oldText: "a", newText: "b" });
    expect(d.isError).toBe(true);
  });

  test("BOM is preserved", async () => {
    await writeFile(join(tmp.dir, "b.txt"), "\uFEFFhello\n");
    await createEditTool({ cwd: tmp.dir }).execute("1", { path: "b.txt", oldText: "hello", newText: "bye" });
    expect(await read("b.txt")).toBe("\uFEFFbye\n");
  });

  test("invalid parameters", async () => {
    const tool = createEditTool({ cwd: tmp.dir });
    for (const bad of [{}, { path: "a", oldText: "x" }, { path: "a", oldText: 1, newText: "y" }]) {
      const r = await tool.execute("1", bad);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("Invalid parameters for edit");
    }
  });

  test("describe", () => {
    const d = createEditTool({ cwd: tmp.dir }).describe!({ path: "e.txt", oldText: "a", newText: "b" });
    expect(d).toEqual({ action: "edit", resource: join(tmp.dir, "e.txt"), summary: `Edit ${join(tmp.dir, "e.txt")}` });
  });
});
