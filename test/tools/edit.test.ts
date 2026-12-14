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

  test("fuzzy fallback: indent-only miss matches uniquely and is reported", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "if (x) {\n    doThing();\n}\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "f.txt",
      oldText: "\tdoThing();",
      newText: "\tdoOther();",
    });
    expect(r.isError).toBeUndefined();
    expect(r.details).toMatchObject({ fuzzy: "indent" });
    expect(await read("f.txt")).toBe("if (x) {\n    doOther();\n}\n");
  });

  test("fuzzy fallback refuses an ambiguous indent-insensitive match", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "  same();\n    same();\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "f.txt", oldText: "\tsame();", newText: "\tdiff();" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("indent-insensitive search found 2");
    expect(await read("f.txt")).toBe("  same();\n    same();\n");
  });

  test("multi-edit applies several replacements matched against the original", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "alpha\nbeta\ngamma\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "f.txt",
      edits: [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "gamma", newText: "GAMMA\nextra" },
      ],
    });
    expect(r.isError).toBeUndefined();
    expect(await read("f.txt")).toBe("ALPHA\nbeta\nGAMMA\nextra\n");
    expect(r.details).toMatchObject({ editsApplied: 2 });
    expect((r.details as { diffs?: unknown[] }).diffs).toHaveLength(2);
  });

  test("multi-edit is all-or-nothing when one edit fails", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "alpha\nbeta\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "f.txt",
      edits: [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "missing", newText: "x" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Edit 2");
    expect(await read("f.txt")).toBe("alpha\nbeta\n");
  });

  test("multi-edit refuses overlapping ranges", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "abcdef\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "f.txt",
      edits: [
        { oldText: "abc", newText: "x" },
        { oldText: "cd", newText: "y" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("overlap");
    expect(await read("f.txt")).toBe("abcdef\n");
  });

  test("describe", () => {
    const d = createEditTool({ cwd: tmp.dir }).describe!({ path: "e.txt", oldText: "a", newText: "b" });
    expect(d).toEqual({ action: "edit", resource: join(tmp.dir, "e.txt"), summary: `Edit ${join(tmp.dir, "e.txt")}` });
  });

  test("line-1 BOM edit keeps BOM once and strips any duplicated BOM", async () => {
    await writeFile(join(tmp.dir, "bom.txt"), "\uFEFFfirst\nsecond\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "bom.txt",
      oldText: "first",
      newText: "\uFEFFFIRST",
    });
    expect(r.isError).toBeUndefined();
    expect(await read("bom.txt")).toBe("\uFEFFFIRST\nsecond\n");
  });

  test("fuzzy fallback handles leading blank line parity, over-indent, and reports real diff", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "fn() {\n    keep();\n}\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "f.txt",
      oldText: "\n\tkeep();",
      newText: "\n\t  next();",
    });
    expect(r.isError).toBeUndefined();
    expect(await read("f.txt")).toBe("fn() {\n      next();\n}\n");
    expect(r.details).toMatchObject({
      fuzzy: "indent",
      diff: { oldText: "    keep();", newText: "      next();" },
    });
  });

  test("mixed line-ending multi-edit keeps untouched CRLF lines intact", async () => {
    await writeFile(join(tmp.dir, "mix.txt"), "top\r\nmid\nlast\r\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "mix.txt",
      edits: [
        { oldText: "top", newText: "TOP" },
        { oldText: "last", newText: "LAST" },
      ],
    });
    expect(r.isError).toBeUndefined();
    expect(await read("mix.txt")).toBe("TOP\r\nmid\nLAST\r\n");
  });
});
