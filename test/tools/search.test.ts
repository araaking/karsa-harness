import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGlobTool, createGrepTool, createLsTool } from "../../src/tools/search";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
  await mkdir(join(tmp.dir, "src", "sub"), { recursive: true });
  await mkdir(join(tmp.dir, "node_modules", "dep"), { recursive: true });
  await writeFile(join(tmp.dir, "src", "a.ts"), "const needle = 1;\nNEEDLE upper\nplain\n");
  await writeFile(join(tmp.dir, "src", "sub", "b.md"), "needle in markdown\n");
  await writeFile(join(tmp.dir, "node_modules", "dep", "c.ts"), "needle in dep\n");
  await writeFile(join(tmp.dir, ".gitignore"), "ignored.txt\n*.log\n");
  await writeFile(join(tmp.dir, "ignored.txt"), "needle ignored\n");
  await writeFile(join(tmp.dir, "x.log"), "needle log\n");
});
afterEach(async () => {
  await tmp.cleanup();
});

describe("grep", () => {
  test("literal search finds matches and skips node_modules/.gitignore", async () => {
    const r = await createGrepTool({ cwd: tmp.dir }).execute("1", { pattern: "needle" });
    expect(r.isError).toBeUndefined();
    const text = textOf(r);
    expect(text).toContain("src/a.ts:1: const needle = 1;");
    expect(text).toContain("src/sub/b.md:1: needle in markdown");
    expect(text).not.toContain("node_modules");
    expect(text).not.toContain("ignored");
    expect(text).not.toContain("x.log");
    expect(r.details).toMatchObject({ matches: 2 });
  });

  test("case-insensitive and regex modes", async () => {
    const grep = createGrepTool({ cwd: tmp.dir });
    const ci = await grep.execute("1", { pattern: "NEEDLE", caseSensitive: false });
    expect(textOf(ci)).toContain("src/a.ts:2:");
    const re = await grep.execute("2", { pattern: "nee+dle", regex: true });
    expect(textOf(re)).toContain("src/a.ts:1:");
    const bad = await grep.execute("3", { pattern: "(", regex: true });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("Invalid regular expression");
  });

  test("include glob filters files; no matches is a clean result", async () => {
    const grep = createGrepTool({ cwd: tmp.dir });
    const r = await grep.execute("1", { pattern: "needle", include: "*.md" });
    expect(textOf(r)).toBe("src/sub/b.md:1: needle in markdown");
    const none = await grep.execute("2", { pattern: "absent-word" });
    expect(none.isError).toBeUndefined();
    expect(textOf(none)).toContain("No matches");
  });

  test("output is capped (token budget) with a narrowing marker", async () => {
    await writeFile(join(tmp.dir, "big.txt"), Array.from({ length: 300 }, (_, i) => `needle line ${i}`).join("\n"));
    const r = await createGrepTool({ cwd: tmp.dir }).execute("1", { path: "big.txt", pattern: "needle" });
    expect(r.details).toMatchObject({ matches: 100, truncated: true });
    expect(textOf(r)).toContain("narrow path/include/pattern");
  });

  test("single-file path searches just that file", async () => {
    const r = await createGrepTool({ cwd: tmp.dir }).execute("1", { path: "src/a.ts", pattern: "plain" });
    expect(textOf(r)).toContain(":3: plain");
    expect(textOf(r)).not.toContain("b.md");
  });

  test("skips secret files, honors parent .gitignore from a subdir, tolerates [z-a], CRLF $, and long lines", async () => {
    await writeFile(join(tmp.dir, ".env"), "SECRET_NEEDLE=1\n");
    await writeFile(join(tmp.dir, ".gitignore"), "ignored.txt\n*.log\n[z-a]\n");
    await writeFile(join(tmp.dir, "src", "sub", "skip.log"), "needle in sub log\n");
    await writeFile(join(tmp.dir, "src", "crlf.txt"), "alpha needle\r\n");
    await writeFile(join(tmp.dir, "src", "minified.js"), "needle " + "x".repeat(700) + "\n");
    await writeFile(join(tmp.dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 110, 101]));

    const subGrep = await createGrepTool({ cwd: tmp.dir }).execute("1", {
      path: "src/sub",
      pattern: "needle",
    });
    expect(textOf(subGrep)).not.toContain("skip.log");

    const allGrep = await createGrepTool({ cwd: tmp.dir }).execute("2", { pattern: "needle" });
    expect(textOf(allGrep)).not.toContain("SECRET_NEEDLE");
    expect(textOf(allGrep)).toContain("src/minified.js:1: needle");

    const eolRe = await createGrepTool({ cwd: tmp.dir }).execute("3", {
      path: "src/crlf.txt",
      pattern: "needle$",
      regex: true,
    });
    expect(textOf(eolRe)).toContain("alpha needle");

    const binErr = await createGrepTool({ cwd: tmp.dir }).execute("4", { path: "bin.dat", pattern: "x" });
    expect(binErr.isError).toBe(true);
    expect(textOf(binErr)).toContain("binary file");
  });
});

describe("glob", () => {
  test("** and * patterns, ignored folders skipped", async () => {
    const glob = createGlobTool({ cwd: tmp.dir });
    const ts = await glob.execute("1", { pattern: "**/*.ts" });
    expect(textOf(ts)).toBe("src/a.ts");
    const all = await glob.execute("2", { pattern: "src/**" });
    expect(textOf(all)).toContain("src/sub/b.md");
    const none = await glob.execute("3", { pattern: "**/*.rs" });
    expect(textOf(none)).toContain("No files match");
  });

  test("**/ does not match partial segment prefixes", async () => {
    await writeFile(join(tmp.dir, "src", "xbar.ts"), "export {};\n");
    await writeFile(join(tmp.dir, "src", "bar.ts"), "export {};\n");
    const r = await createGlobTool({ cwd: tmp.dir }).execute("1", { pattern: "**/bar.ts" });
    expect(textOf(r)).toBe("src/bar.ts");
    expect(textOf(r)).not.toContain("xbar.ts");
  });
});

describe("ls", () => {
  test("lists folders first with trailing slashes", async () => {
    const r = await createLsTool({ cwd: tmp.dir }).execute("1", { path: "src" });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toBe("sub/\na.ts");
    expect(r.details).toMatchObject({ entries: [{ name: "sub", type: "dir" }, { name: "a.ts", type: "file" }] });
  });

  test("missing folder is an error", async () => {
    const r = await createLsTool({ cwd: tmp.dir }).execute("1", { path: "nope" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Path not found");
  });
});
