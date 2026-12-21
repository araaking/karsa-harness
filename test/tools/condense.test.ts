import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTools } from "../../src/tools";
import { createBashTool, type BashDetails } from "../../src/tools/bash";
import { condenseOutput } from "../../src/tools/condense";
import { byName, makeTmp, textOf } from "./helpers";

const ok = { failed: false };

describe("condenseOutput", () => {
  const numbered = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word}${i + 1}\n`).join("");

  test("long output: worded lines that differ only in their numbers keep the first and the last", () => {
    const raw = `start\n${numbered("downloading part ", 400)}done\n`;
    const text = "start\ndownloading part 1\n[… 398 similar lines]\ndownloading part 400\ndone\n";
    expect(condenseOutput(raw, ok)).toEqual({ text, folded: true });
  });

  test("numbers that may be the answer stay: short output, and bare columns of figures of any length", () => {
    for (const raw of [numbered("user ", 50), numbered("", 5_000), numbered("2024-01-01T00:00:00Z | ", 1_000)]) {
      expect(condenseOutput(raw, ok)).toEqual({ text: raw, folded: false });
    }
  });

  test("three lines stay", () => {
    const raw = "a very long repeated line 1\na very long repeated line 2\na very long repeated line 3\n";
    expect(condenseOutput(raw, ok)).toEqual({ text: raw, folded: false });
  });

  test("escape codes go, progress rewrites collapse to their last state, CRLF is not a rewrite", () => {
    expect(condenseOutput("\x1b[32mok\x1b[0m\r\nx\x1b]0;title\x07\r\n", ok)).toEqual({ text: "ok\nx\n", folded: false });
    expect(condenseOutput("10%\r50%\r100%\x1b[K\nnext\n", ok)).toEqual({ text: "100%\nnext\n", folded: true });
  });

  test("a small saving is not worth folding", () => {
    const raw = `${"x".repeat(2000)}\nl\nl\nl\nl\n`;
    expect(condenseOutput(raw, ok)).toEqual({ text: raw, folded: false });
  });

  test("the last 40 lines of a failed command are never folded", () => {
    const raw = `${"same line\n".repeat(100)}`;
    const out = condenseOutput(raw, { failed: true }).text.split("\n");
    expect(out.slice(0, 2)).toEqual(["same line", "[… 59 more equal lines]"]);
    expect(out.filter((l) => l === "same line")).toHaveLength(41);
  });

  test("JSON and diffs are left alone", () => {
    const json = `[\n${"  1,\n".repeat(20)}  2\n]\n`;
    const diff = `diff --git a/x b/x\n@@ -1,9 +1,9 @@\n${"+same\n".repeat(20)}`;
    expect(condenseOutput(json, ok).text).toBe(json);
    expect(condenseOutput(diff, ok).text).toBe(diff);
  });
});

describe("bash condense", () => {
  let tmp: Awaited<ReturnType<typeof makeTmp>>;
  beforeEach(async () => {
    tmp = await makeTmp();
  });
  afterEach(async () => {
    await tmp.cleanup();
  });
  const outputsDir = () => join(tmp.dir, "outputs");

  test("is on by default; the file keeps the untouched bytes and the result names it", async () => {
    const tool = byName(createTools({ cwd: tmp.dir, outputsDir: outputsDir() }), "bash");
    const r = await tool.execute("c1", { command: "for i in $(seq 1 50); do echo the same step; done" });
    const path = (r.details as BashDetails).outputPath;
    expect(textOf(r)).toStartWith(`the same step\n[… 49 more equal lines]\n[output condensed; full output: ${path}]\n[exit 0`);
    expect((await readFile(path, "utf8")).split("\n")).toHaveLength(51);
  });

  test("condense: false passes the output through", async () => {
    const tool = createBashTool({ cwd: tmp.dir, outputsDir: outputsDir(), condense: false });
    const r = await tool.execute("c2", { command: "for i in 1 2 3 4 5; do echo step $i; done" });
    expect(textOf(r)).toContain("step 4\nstep 5\n");
    expect(textOf(r)).not.toContain("condensed");
  });
});

describe("bash describe", () => {
  const describeOf = (command: string) => createBashTool({ cwd: "/", outputsDir: "/x" }).describe!({ command });

  test("a short command needs no detail", () => {
    expect(describeOf("ls -la")).toEqual({ action: "bash", resource: "ls -la", summary: "Run: ls -la" });
  });

  test("a cut command says so and carries the whole text", () => {
    const command = "echo 'running the standard safe project status check before we continue now' ; rm -rf ~/work/src";
    const d = describeOf(command);
    expect(d.summary).toMatch(/… \(\+\d+ more characters\)$/);
    expect(d.detail).toBe(command);
  });

  test("terminal controls never reach the summary", () => {
    const d = describeOf("echo a \x1b[2K\x1b]0;x\x07b");
    expect(d.summary).toBe("Run: echo a b");
    expect(d.detail).toBeDefined();
  });
});

describe("write/edit describe", () => {
  const tools = createTools({ cwd: "/w", outputsDir: "/x" });
  test("a long path is cut in the summary and given whole in detail", () => {
    const path = `/w/${"deep/".repeat(40)}file.ts`;
    for (const [name, args] of [["write", { path, content: "x" }], ["edit", { path, oldText: "a", newText: "b" }]] as const) {
      const d = byName(tools, name).describe!(args);
      expect(d.summary).toContain("chars)…");
      expect(d.detail).toBe(resolve(path));
    }
    expect(byName(tools, "write").describe!({ path: "a.ts", content: "x" }).detail).toBeUndefined();
  });
});
