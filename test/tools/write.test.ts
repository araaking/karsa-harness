import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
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
});
