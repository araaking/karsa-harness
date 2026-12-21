import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore } from "../../src/core/file-state";
import { createTools } from "../../src/tools";
import { byName, makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

test("createTools({ fileState }) shares one store across read, edit and write", async () => {
  const tools = createTools({ cwd: tmp.dir, outputsDir: join(tmp.dir, "out"), fileState: createFileStateStore() });
  await writeFile(join(tmp.dir, "f.txt"), "one\n");
  expect((await byName(tools, "edit").execute("1", { path: "f.txt", oldText: "one", newText: "1" })).isError).toBe(true);
  expect((await byName(tools, "write").execute("2", { path: "f.txt", content: "x" })).isError).toBe(true);
  await byName(tools, "read").execute("3", { path: "f.txt" });
  expect((await byName(tools, "edit").execute("4", { path: "f.txt", oldText: "one", newText: "1" })).isError).toBeUndefined();
  expect(textOf(await byName(tools, "write").execute("5", { path: "f.txt", content: "x" }))).toContain("Overwrote");
});

test("createTools without fileState enforces nothing", async () => {
  const tools = createTools({ cwd: tmp.dir, outputsDir: join(tmp.dir, "out") });
  await writeFile(join(tmp.dir, "f.txt"), "one\n");
  expect((await byName(tools, "edit").execute("1", { path: "f.txt", oldText: "one", newText: "1" })).isError).toBeUndefined();
});
