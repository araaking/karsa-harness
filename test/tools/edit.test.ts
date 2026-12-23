import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore } from "../../src/core/file-state";
import { createEditTool } from "../../src/tools/edit";
import { createReadTool } from "../../src/tools/read";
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

  test("BUG-01: a Latin-1 file is refused and its bytes stay untouched", async () => {
    const before = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    await writeFile(join(tmp.dir, "latin.txt"), before);
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "latin.txt", oldText: "caf", newText: "CAF" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("not valid UTF-8; edit refuses to rewrite it");
    expect(Buffer.compare(before, await readFile(join(tmp.dir, "latin.txt")))).toBe(0);
    const multi = await createEditTool({ cwd: tmp.dir }).execute("2", { path: "latin.txt", edits: [{ oldText: "caf", newText: "CAF" }] });
    expect(multi.isError).toBe(true);
    expect(Buffer.compare(before, await readFile(join(tmp.dir, "latin.txt")))).toBe(0);
  });

  test("a UTF-8 BOM is kept and still decodes", async () => {
    await writeFile(join(tmp.dir, "bom.txt"), "\uFEFFhello\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "bom.txt", oldText: "hello", newText: "bye" });
    expect(r.isError).toBeUndefined();
    expect(await read("bom.txt")).toBe("\uFEFFbye\n");
  });

  test("BUG-26: two parallel edits to one file both land", async () => {
    await writeFile(join(tmp.dir, "p.txt"), "alpha\nbeta\n");
    const tool = createEditTool({ cwd: tmp.dir });
    const [a, b] = await Promise.all([
      tool.execute("1", { path: "p.txt", oldText: "alpha", newText: "ALPHA" }),
      tool.execute("2", { path: "p.txt", oldText: "beta", newText: "BETA" }),
    ]);
    expect(a.isError).toBeUndefined();
    expect(b.isError).toBeUndefined();
    expect(await read("p.txt")).toBe("ALPHA\nBETA\n");
  });

  test("many parallel edits to one file all land", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line${i}`);
    await writeFile(join(tmp.dir, "many.txt"), lines.join("\n") + "\n");
    const tool = createEditTool({ cwd: tmp.dir });
    await Promise.all(lines.map((l, i) => tool.execute(String(i), { path: "many.txt", oldText: l + "\n", newText: l.toUpperCase() + "\n" })));
    expect(await read("many.txt")).toBe(lines.map((l) => l.toUpperCase()).join("\n") + "\n");
  });

  test("BUG-21: the write is atomic (no temp file left) and keeps the file mode", async () => {
    const p = join(tmp.dir, "m.txt");
    await writeFile(p, "one\n");
    if (process.platform !== "win32") await chmod(p, 0o640);
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "m.txt", oldText: "one", newText: "two" });
    expect(r.isError).toBeUndefined();
    expect(await read("m.txt")).toBe("two\n");
    expect((await readdir(tmp.dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    if (process.platform !== "win32") expect((await stat(p)).mode & 0o777).toBe(0o640);
  });

  test("BUG-22: an exact match on an LF-only line of a CRLF-majority file keeps LF endings", async () => {
    await writeFile(join(tmp.dir, "x.txt"), "a\r\nb\r\nc\r\nd\ne\nf\r\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", { path: "x.txt", oldText: "d\ne", newText: "D\nE\nE2" });
    expect(r.isError).toBeUndefined();
    expect(await read("x.txt")).toBe("a\r\nb\r\nc\r\nD\nE\nE2\nf\r\n");
  });

  test("BUG-22: a single-line match on an LF line of a CRLF-majority file stays LF; on a CRLF line stays CRLF", async () => {
    await writeFile(join(tmp.dir, "y.txt"), "a\r\nb\r\nc\r\nd\ne\n");
    const tool = createEditTool({ cwd: tmp.dir });
    await tool.execute("1", { path: "y.txt", oldText: "d", newText: "d1\nd2" });
    expect(await read("y.txt")).toBe("a\r\nb\r\nc\r\nd1\nd2\ne\n");
    await tool.execute("2", { path: "y.txt", oldText: "b", newText: "b1\nb2" });
    expect(await read("y.txt")).toBe("a\r\nb1\r\nb2\r\nc\r\nd1\nd2\ne\n");
  });

  test("BUG-22: the multi-edit form keeps each region's own endings too", async () => {
    await writeFile(join(tmp.dir, "z.txt"), "a\r\nb\r\nc\r\nd\ne\n");
    const r = await createEditTool({ cwd: tmp.dir }).execute("1", {
      path: "z.txt",
      edits: [
        { oldText: "d", newText: "d1\nd2" },
        { oldText: "a", newText: "a1\na2" },
      ],
    });
    expect(r.isError).toBeUndefined();
    expect(await read("z.txt")).toBe("a1\r\na2\r\nb\r\nc\r\nd1\nd2\ne\n");
  });

  describe("tiers (P1-4)", () => {
    const run = (name: string, p: Record<string, unknown>) => createEditTool({ cwd: tmp.dir }).execute("1", { path: name, ...p });

    test("curly quotes in the file vs straight quotes in oldText: typographic tier", async () => {
      await writeFile(join(tmp.dir, "t.txt"), "say \u201Chi\u201D now\n");
      const r = await run("t.txt", { oldText: 'say "hi"', newText: 'say "bye"' });
      expect(r.isError).toBeUndefined();
      expect(r.details).toMatchObject({ tier: "typographic" });
      expect(textOf(r)).toContain("typographic");
      expect(await read("t.txt")).toBe('say "bye" now\n');
    });

    test("NBSP and em dash fold to ASCII", async () => {
      await writeFile(join(tmp.dir, "n.txt"), "a\u00A0b \u2014 c\n");
      const r = await run("n.txt", { oldText: "a b - c", newText: "X" });
      expect(r.details).toMatchObject({ tier: "typographic" });
      expect(await read("n.txt")).toBe("X\n");
    });

    test("trailing whitespace in the file: trailing-ws tier", async () => {
      await writeFile(join(tmp.dir, "w.txt"), "one  \ntwo\t\nthree\n");
      const r = await run("w.txt", { oldText: "one\ntwo", newText: "1\n2" });
      expect(r.isError).toBeUndefined();
      expect(r.details).toMatchObject({ tier: "trailing-ws" });
      expect(await read("w.txt")).toBe("1\n2\nthree\n");
    });

    test("tab vs spaces: indent tier, reported as fuzzy", async () => {
      await writeFile(join(tmp.dir, "i.txt"), "{\n    a();\n}\n");
      const r = await run("i.txt", { oldText: "\ta();", newText: "\tb();" });
      expect(r.details).toMatchObject({ tier: "indent", fuzzy: "indent" });
      expect(await read("i.txt")).toBe("{\n    b();\n}\n");
    });

    test("two exact hits: error names both lines, file untouched, no fall-through", async () => {
      await writeFile(join(tmp.dir, "d.txt"), "x\ndup\ny\ndup\n");
      const r = await run("d.txt", { oldText: "dup", newText: "z" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("lines 2, 4");
      expect(r.details).toMatchObject({ reason: "ambiguous", lines: [2, 4] });
      expect(await read("d.txt")).toBe("x\ndup\ny\ndup\n");
    });

    test("the first tier that hits decides: one typographic hit wins over later indent hits", async () => {
      await writeFile(join(tmp.dir, "o.txt"), "\u201Cq\u201D\n  \"q\"\n");
      // exact finds the straight-quote line once: decided at tier exact
      const r = await run("o.txt", { oldText: '"q"', newText: "Z" });
      expect(r.details).toMatchObject({ tier: "exact" });
      expect(await read("o.txt")).toBe("\u201Cq\u201D\n  Z\n");
    });

    test("replaceAll replaces every exact occurrence", async () => {
      await writeFile(join(tmp.dir, "a.txt"), "foo 1\nfoo 2\nbar\nfoo 3\n");
      const r = await run("a.txt", { oldText: "foo", newText: "baz", replaceAll: true });
      expect(r.isError).toBeUndefined();
      expect(await read("a.txt")).toBe("baz 1\nbaz 2\nbar\nbaz 3\n");
      expect(r.details).toMatchObject({ replacements: 3 });
    });

    test("replaceAll is refused when only the indent tier matches", async () => {
      await writeFile(join(tmp.dir, "b.txt"), "  go();\n    go();\n");
      const r = await run("b.txt", { oldText: "\tgo();", newText: "\tstop();", replaceAll: true });
      expect(r.isError).toBe(true);
      expect(await read("b.txt")).toBe("  go();\n    go();\n");
    });

    test("success reports a context snippet around the edit", async () => {
      await writeFile(join(tmp.dir, "c.txt"), Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n");
      const r = await run("c.txt", { oldText: "l10", newText: "TEN" });
      expect(textOf(r)).toContain("10: TEN");
      expect(textOf(r)).toContain("7: l7");
      expect(textOf(r)).toContain("13: l13");
      expect(textOf(r)).not.toContain("14: l14");
    });

    test("failure counter: 2nd failure quotes the closest lines, 4th suggests read/write; success resets", async () => {
      await writeFile(join(tmp.dir, "f.txt"), "function alpha() {}\nfunction beta() {}\n");
      const tool = createEditTool({ cwd: tmp.dir });
      const miss = () => tool.execute("1", { path: "f.txt", oldText: "function alpah() {}", newText: "x" });
      const first = textOf(await miss());
      expect(first).toContain("Closest lines: 1");
      expect(first).not.toContain("function alpha() {}");
      expect(textOf(await miss())).toContain("1: function alpha() {}");
      await miss();
      expect(textOf(await miss())).toContain("read it again");
      await tool.execute("2", { path: "f.txt", oldText: "beta", newText: "BETA" });
      expect(textOf(await miss())).toContain("Closest lines: 1");
    });
  });

  describe("FileState CAS (P1-5)", () => {
    const setup = async (content = "one\ntwo\n") => {
      const fileState = createFileStateStore();
      const path = join(tmp.dir, "s.txt");
      await writeFile(path, content);
      return {
        fileState,
        path,
        edit: createEditTool({ cwd: tmp.dir, fileState }),
        reader: createReadTool({ cwd: tmp.dir, fileState }),
      };
    };

    test("editing a file never read is refused", async () => {
      const { edit } = await setup();
      const r = await edit.execute("1", { path: "s.txt", oldText: "one", newText: "1" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("not read");
      expect(await read("s.txt")).toBe("one\ntwo\n");
    });

    test("read then edit succeeds; a second edit right after needs no re-read", async () => {
      const { edit, reader } = await setup();
      await reader.execute("1", { path: "s.txt" });
      expect((await edit.execute("2", { path: "s.txt", oldText: "one", newText: "1" })).isError).toBeUndefined();
      expect((await edit.execute("3", { path: "s.txt", oldText: "two", newText: "2" })).isError).toBeUndefined();
      expect(await read("s.txt")).toBe("1\n2\n");
    });

    test("an external change between read and edit is refused with 'read it again'", async () => {
      const { edit, reader, path } = await setup();
      await reader.execute("1", { path: "s.txt" });
      await writeFile(path, "one\nTWO changed elsewhere\n");
      const r = await edit.execute("2", { path: "s.txt", oldText: "one", newText: "1" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("read it again");
      expect(await read("s.txt")).toBe("one\nTWO changed elsewhere\n");
    });

    test("a touch without a content change is still fresh", async () => {
      const { edit, reader, path } = await setup();
      await reader.execute("1", { path: "s.txt" });
      await writeFile(path, "one\ntwo\n"); // new mtime, same bytes
      expect((await edit.execute("2", { path: "s.txt", oldText: "one", newText: "1" })).isError).toBeUndefined();
    });

    test("a partial read (offset/limit) still records the file", async () => {
      const { edit, reader } = await setup("a\nb\nc\n");
      await reader.execute("1", { path: "s.txt", offset: 2, limit: 1 });
      expect((await edit.execute("2", { path: "s.txt", oldText: "c", newText: "C" })).isError).toBeUndefined();
    });

    test("without a store nothing is enforced (standalone tool)", async () => {
      await writeFile(join(tmp.dir, "n.txt"), "x\n");
      expect((await createEditTool({ cwd: tmp.dir }).execute("1", { path: "n.txt", oldText: "x", newText: "y" })).isError).toBeUndefined();
    });
  });
});

// F1-11 AC3: a masked value must not be written back over the real one.
describe("edit refuses a new redaction placeholder", () => {
  test("in either form, whatever the case of the variable name; nothing is written", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "key = real\n");
    const tool = createEditTool({ cwd: tmp.dir });
    for (const marker of ["[REDACTED:API_KEY]", "[REDACTED:api_key]", "[REDACTED]"]) {
      const r = await tool.execute("1", { path: "f.txt", oldText: "real", newText: marker });
      expect([marker, r.isError]).toEqual([marker, true]);
      expect(textOf(r)).toContain("placeholder");
    }
    expect(await read("f.txt")).toBe("key = real\n");
  });

  test("a placeholder the file already holds may stay", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "a = [REDACTED:API_KEY]\nb = 1\n");
    const tool = createEditTool({ cwd: tmp.dir });
    const r = await tool.execute("1", { path: "f.txt", oldText: "a = [REDACTED:API_KEY]\nb = 1", newText: "a = [REDACTED:API_KEY]\nb = 2" });
    expect(r.isError).toBeUndefined();
    expect(await read("f.txt")).toBe("a = [REDACTED:API_KEY]\nb = 2\n");
  });
});
