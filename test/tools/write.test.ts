import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore } from "../../src/core/file-state";
import { createEditTool } from "../../src/tools/edit";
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

describe("partial reads (IMP-05)", () => {
  const body = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const setup = async (content = body) => {
    const fileState = createFileStateStore();
    const path = join(tmp.dir, "p.txt");
    await writeFile(path, content);
    const reader = createReadTool({ cwd: tmp.dir, fileState });
    const writer = createWriteTool({ cwd: tmp.dir, fileState });
    const editor = createEditTool({ cwd: tmp.dir, fileState });
    return {
      path,
      read: (args: { offset?: number; limit?: number } = {}) => reader.execute("r", { path, ...args }),
      write: () => writer.execute("w", { path, content: "new\n" }),
      edit: (oldText: string, newText: string) => editor.execute("e", { path, oldText, newText }),
    };
  };
  const expectPartial = async (s: Awaited<ReturnType<typeof setup>>, content = body) => {
    const r = await s.write();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("only read in part");
    expect(r.details).toMatchObject({ reason: "file_state", status: "partial" });
    expect(await readFile(s.path, "utf8")).toBe(content);
  };

  test("a read with limit does not allow an overwrite", async () => {
    const s = await setup();
    await s.read({ limit: 3 });
    await expectPartial(s);
  });

  test("a read that starts past line 1 does not allow an overwrite", async () => {
    const s = await setup();
    await s.read({ offset: 2 });
    await expectPartial(s);
  });

  test("reads that together cover the whole file allow an overwrite, in either order", async () => {
    for (const windows of [
      [{ limit: 4 }, { offset: 5 }],
      [{ offset: 5 }, { limit: 4 }],
    ]) {
      const s = await setup();
      for (const w of windows) await s.read(w);
      expect((await s.write()).isError).toBeUndefined();
    }
  });

  test("a gap between two reads keeps the file partial", async () => {
    const s = await setup();
    await s.read({ limit: 4 });
    await s.read({ offset: 6 });
    await expectPartial(s);
  });

  test("lines read before the file changed do not count for the new text", async () => {
    const s = await setup();
    await s.read({ limit: 4 });
    const changed = body.replace("line 1\n", "line one\n");
    await writeFile(s.path, changed);
    await s.read({ offset: 5 });
    await expectPartial(s, changed);
  });

  test("a narrower read of a file already seen whole changes nothing", async () => {
    const s = await setup();
    await s.read();
    await s.read({ limit: 2 });
    expect((await s.write()).isError).toBeUndefined();
  });

  test("a read past the end shows nothing and records nothing", async () => {
    const s = await setup();
    await s.read({ offset: 50 });
    const r = await s.edit("line 1\n", "x\n");
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("you have not read it");
  });

  test("a line too long to be shown whole leaves the file partial", async () => {
    const long = `${"a".repeat(60 * 1024)}\n`;
    const s = await setup(long);
    await s.read();
    await expectPartial(s, long);
  });

  test("edit is allowed after a partial read and does not turn it into a full one", async () => {
    const s = await setup();
    await s.read({ limit: 2 });
    expect((await s.edit("line 2", "line two")).isError).toBeUndefined();
    expect((await s.edit("line two", "LINE 2")).isError).toBeUndefined();
    await expectPartial(s, body.replace("line 2", "LINE 2"));
    await s.read();
    expect((await s.write()).isError).toBeUndefined();
  });

  test("an edit of a file seen whole keeps it that way", async () => {
    const s = await setup();
    await s.read();
    expect((await s.edit("line 2", "line two")).isError).toBeUndefined();
    expect((await s.write()).isError).toBeUndefined();
  });

  test("an empty file and a file the agent wrote itself are seen whole", async () => {
    const empty = await setup("");
    await empty.read();
    expect((await empty.write()).isError).toBeUndefined();
    const created = createWriteTool({ cwd: tmp.dir, fileState: createFileStateStore() });
    await created.execute("1", { path: "own.txt", content: body });
    expect((await created.execute("2", { path: "own.txt", content: "b" })).isError).toBeUndefined();
  });
});

// F1-11 AC3: a masked value must not be written back over the real one.
describe("write refuses a new redaction placeholder", () => {
  test("over an existing file and in a new one; nothing is written", async () => {
    await writeFile(join(tmp.dir, "f.txt"), "key = real\n");
    const tool = createWriteTool({ cwd: tmp.dir });
    for (const [path, marker] of [["f.txt", "[REDACTED:API_KEY]"], ["new.txt", "[REDACTED:api_key]"], ["new.txt", "[REDACTED]"]] as const) {
      const r = await tool.execute("1", { path, content: `key = ${marker}\n` });
      expect([path, marker, r.isError]).toEqual([path, marker, true]);
      expect(textOf(r)).toContain("placeholder");
    }
    expect(await readFile(join(tmp.dir, "f.txt"), "utf8")).toBe("key = real\n");
    expect(await readdir(tmp.dir)).toEqual(["f.txt"]);
  });
});
