import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_EDIT } from "../../src/config";
import { createFileTools } from "../../src/tools";
import { createEditTool, lineAnchor } from "../../src/tools/edit";
import { createReadTool } from "../../src/tools/read";
import { byName, makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(() => tmp.cleanup());

const put = (name: string, text: string) => writeFile(join(tmp.dir, name), text);
const get = (name: string) => readFile(join(tmp.dir, name), "utf8");
const anchored = () => createEditTool({ cwd: tmp.dir, anchors: true });
const run = (args: Record<string, unknown>) => anchored().execute("e", args);

describe("anchored edits (F2-13)", () => {
  test("a line that appears twice: exactly the anchored one is replaced", async () => {
    await put("a.ts", "}\nfoo\n}\n");
    const r = await run({ path: "a.ts", startAnchor: lineAnchor(3, "}"), newText: "};" });
    expect(r.isError).toBeUndefined();
    expect(await get("a.ts")).toBe("}\nfoo\n};\n");
  });

  test("a repeated range is replaced at its anchored place, CRLF kept", async () => {
    await put("a.ts", "a\r\nb\r\na\r\nb\r\nc\r\n");
    const r = await run({ path: "a.ts", startAnchor: lineAnchor(3, "a"), endAnchor: lineAnchor(4, "b"), newText: "x\ny\nz\n" });
    expect(r.isError).toBeUndefined();
    expect(await get("a.ts")).toBe("a\r\nb\r\nx\r\ny\r\nz\r\nc\r\n");
  });

  test("an empty newText removes the lines", async () => {
    await put("a.ts", "a\nb\nc\n");
    await run({ path: "a.ts", startAnchor: lineAnchor(2, "b"), newText: "" });
    expect(await get("a.ts")).toBe("a\nc\n");
    await put("b.ts", "a\nb");
    await run({ path: "b.ts", startAnchor: lineAnchor(2, "b"), newText: "" });
    expect(await get("b.ts")).toBe("a");
  });

  test("a stale anchor is refused and nothing is written", async () => {
    await put("a.ts", "a\nchanged\nc\n");
    const r = await run({ path: "a.ts", startAnchor: lineAnchor(2, "b"), newText: "B" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Stale startAnchor");
    expect(await get("a.ts")).toBe("a\nchanged\nc\n");
  });

  test("anchors cannot be mixed with oldText, and an end anchor needs a start anchor", async () => {
    await put("a.ts", "a\n");
    expect((await run({ path: "a.ts", startAnchor: lineAnchor(1, "a"), oldText: "a", newText: "b" })).isError).toBe(true);
    expect((await run({ path: "a.ts", endAnchor: lineAnchor(1, "a"), newText: "b" })).isError).toBe(true);
    expect(await get("a.ts")).toBe("a\n");
  });

  test("the anchor `read` prints for line 1 of a file with a byte-order mark is accepted", async () => {
    await put("a.ts", "\uFEFFfirst\nsecond\n");
    const shown = textOf(await createReadTool({ cwd: tmp.dir, anchors: true }).execute("r", { path: "a.ts" }));
    const tag = /^(1#[0-9a-f]{4})\|/.exec(shown)![1]!;
    const r = await run({ path: "a.ts", startAnchor: tag, newText: "FIRST" });
    expect(r.isError).toBeUndefined();
    expect(await get("a.ts")).toBe("\uFEFFFIRST\nsecond\n");
  });

  test("off by default: no anchors in the schema, in `read` or in `edit`", async () => {
    expect(DEFAULT_EDIT).toEqual({ anchors: false, patchModels: [] });
    const tools = createFileTools({ cwd: tmp.dir, outputsDir: tmp.dir });
    const edit = byName(tools, "edit");
    expect(Object.keys((edit.parameters as { properties: object }).properties)).not.toContain("startAnchor");
    expect(edit.description).not.toContain("Anchor");
    await put("a.ts", "a\n");
    expect(textOf(await byName(tools, "read").execute("r", { path: "a.ts" }))).toBe("a");
    const r = await edit.execute("e", { path: "a.ts", startAnchor: lineAnchor(1, "a"), newText: "b" });
    expect(r.isError).toBe(true);
    expect(await get("a.ts")).toBe("a\n");
    const on = byName(createFileTools({ cwd: tmp.dir, outputsDir: tmp.dir, editAnchors: true }), "edit");
    expect(Object.keys((on.parameters as { properties: object }).properties)).toContain("startAnchor");
  });
});
