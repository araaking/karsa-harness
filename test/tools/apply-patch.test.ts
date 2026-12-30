import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFileStateStore, hashContent, type FileStateStore } from "../../src/core/file-state";
import { createApplyPatchTool } from "../../src/tools/apply-patch";
import { expectMode } from "../support/platform";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(() => tmp.cleanup());

const at = (name: string) => join(tmp.dir, name);
const put = (name: string, text: string) => writeFile(at(name), text);
const get = (name: string) => readFile(at(name), "utf8");
const exists = (name: string) => stat(at(name)).then(() => true, () => false);

async function seen(state: FileStateStore, name: string, last?: number): Promise<void> {
  const text = await get(name);
  const s = await stat(at(name));
  const total = text.split("\n").length - 1;
  state.recordRead(at(name), { mtimeMs: s.mtimeMs, size: s.size }, hashContent(text), { first: 1, last: last ?? total, total });
}

const update = (path: string, oldText: string, newText: string) => ({ path, edits: [{ oldText, newText }] });

describe("apply_patch is all or nothing (F2-13)", () => {
  test("a third file that does not match leaves the first two as they were", async () => {
    await put("one", "1\n");
    await put("two", "2\n");
    await put("three", "3\n");
    const r = await createApplyPatchTool({ cwd: tmp.dir }).execute("p", {
      files: [update("one", "1", "one"), update("two", "2", "two"), update("three", "nope", "x")],
    });
    expect(r.isError).toBe(true);
    expect([await get("one"), await get("two"), await get("three")]).toEqual(["1\n", "2\n", "3\n"]);
  });

  test("a write that fails half way is rolled back, a deleted file with its mode", async () => {
    await put("one", "1\n");
    await put("gone", "#!/bin/sh\n");
    await chmod(at("gone"), 0o755);
    const r = await createApplyPatchTool({ cwd: tmp.dir }).execute("p", {
      files: [
        update("one", "1", "uno"),
        { path: "gone", op: "delete" },
        { path: "blocker", content: "a file\n" },
        { path: "blocker/child", content: "cannot be\n" },
      ],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("rolled back");
    expect(await get("one")).toBe("1\n");
    expect(await get("gone")).toBe("#!/bin/sh\n");
    expectMode(at("gone"), 0o755);
    expect(await exists("blocker")).toBe(false);
  });

  test("unread, partly read and stale files are refused per file, and nothing is written", async () => {
    await put("read", "a\nb\n");
    await put("unread", "c\n");
    await put("partly", "d\ne\n");
    const state = createFileStateStore();
    await seen(state, "read");
    await seen(state, "partly", 1);
    const tool = createApplyPatchTool({ cwd: tmp.dir, fileState: state });
    const unread = await tool.execute("p", { files: [update("read", "a", "A"), update("unread", "c", "C")] });
    expect(textOf(unread)).toContain("have not read");
    const partial = await tool.execute("p", { files: [update("read", "a", "A"), { path: "partly", content: "new\n" }] });
    expect(textOf(partial)).toContain("read in part");
    await put("read", "a\nchanged\n");
    const stale = await tool.execute("p", { files: [update("read", "a", "A")] });
    expect(textOf(stale)).toContain("changed on disk");
    expect([await get("read"), await get("unread"), await get("partly")]).toEqual(["a\nchanged\n", "c\n", "d\ne\n"]);
  });
});

describe("apply_patch describes every target", () => {
  test("resources: one per file, a delete flagged, content without op is a create", async () => {
    await mkdir(at("d"), { recursive: true });
    const tool = createApplyPatchTool({ cwd: tmp.dir });
    const resources = tool.resources!({ files: [update("a", "x", "y"), { path: "b", content: "1" }, { path: "d/c", op: "delete" }] });
    expect(resources.map((r) => [r.action, r.resource, r.destructive === true])).toEqual([
      ["edit", at("a"), false],
      ["write", at("b"), false],
      ["edit", at("d/c"), true],
    ]);
  });

  test("the preview shows the changes of every file within one limit, a delete with its lines", async () => {
    await put("a", "old a\n");
    await put("gone", "keep me?\n");
    const preview = (await createApplyPatchTool({ cwd: tmp.dir }).preview!({
      files: [update("a", "old a", "new a"), { path: "b", content: "brand new\n" }, { path: "gone", op: "delete" }],
    }))!;
    expect(preview.files).toEqual([at("a"), at("b"), at("gone")]);
    for (const line of ["-old a", "+new a", "+brand new", "-keep me?", "+++ /dev/null", "--- /dev/null"]) {
      expect(preview.diff.split("\n")).toContain(line);
    }
    const lines = Array.from({ length: 500 }, (_, i) => `v ${i}`).join("\n");
    const small = createApplyPatchTool({ cwd: tmp.dir, diffPreviewLines: 30 });
    const cut = (await small.preview!({ files: [{ path: "x", content: lines }, { path: "y", content: lines }] }))!;
    expect(cut.truncated).toBe(true);
    expect(cut.diff.split("\n").length).toBeLessThanOrEqual(30);
    expect(cut.diff).toContain(`+++ b/${at("y")}`);
  });
});

// F1-11 AC3: a masked value must not be written back over the real one.
describe("apply_patch refuses a new redaction placeholder", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["update", update("f", "real", "[REDACTED:API_KEY]")],
    ["update, lowercase name", update("f", "real", "[REDACTED:api_key]")],
    ["overwrite", { path: "f", content: "key = [REDACTED:API_KEY]\n" }],
    ["new file", { path: "new", content: "key = [REDACTED]\n" }],
  ];
  for (const [name, op] of cases) {
    test(name, async () => {
      await put("f", "key = real\n");
      const r = await createApplyPatchTool({ cwd: tmp.dir }).execute("p", { files: [op] });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("placeholder");
      expect(await get("f")).toBe("key = real\n");
      expect(await exists("new")).toBe(false);
    });
  }
});
