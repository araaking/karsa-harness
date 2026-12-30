import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGlobTool, createGrepTool, createLsTool } from "../../src/tools/search";
import { expectKilled } from "../support/platform";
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

describe("grep with a pathological regex (IMP-01)", () => {
  /** Milliseconds and event-loop ticks of a call: ticks stay at 0 when a regex holds the thread. */
  async function timed<T>(run: () => Promise<T>) {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const start = performance.now();
    try {
      const value = await run();
      return { value, ms: performance.now() - start, ticks };
    } finally {
      clearInterval(timer);
    }
  }

  test("linear-time Blood pkg/regex finishes pathological nested-quantifier patterns without blocking", async () => {
    const evil = Array.from({ length: 30 }, (_, i) => `${"a".repeat(24)}!${i}`).join("\n");
    await writeFile(join(tmp.dir, "evil.txt"), evil);
    await writeFile(join(tmp.dir, "1-hit.txt"), "aaab\n");
    await writeFile(join(tmp.dir, "2-evil.txt"), "a".repeat(600));
    const grep = createGrepTool({ cwd: tmp.dir, regexBudgetMs: 300 });
    const r1 = await timed(() => grep.execute("1", { pattern: "(a+)+$", regex: true, path: "evil.txt" }));
    expect(r1.ms).toBeLessThan(200);
    expect(textOf(r1.value)).toContain("No matches for");
    const r2 = await timed(() => grep.execute("2", { pattern: "a*a*a*a*b", regex: true }));
    expect(r2.ms).toBeLessThan(200);
    expect(textOf(r2.value)).toContain("1-hit.txt:1: aaab");
  });

  test("an abort stops it quickly and the event loop keeps running (JS child fallback)", async () => {
    const evil = Array.from({ length: 30 }, (_, i) => `${"a".repeat(26)}!${i}`).join("\n");
    await writeFile(join(tmp.dir, "evil.txt"), evil);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 400);
    const grep = createGrepTool({ cwd: tmp.dir });
    const { value, ms, ticks } = await timed(() => grep.execute("1", { pattern: "(a+(?=a))+$", regex: true }, abort.signal));
    expect(ms).toBeLessThan(2000);
    expect(ticks).toBeGreaterThan(5);
    expect(textOf(value)).toContain("cancelled");
    expect(value.details).toMatchObject({ truncated: true });
  });

  test("one endless line runs out of the time budget; earlier matches are kept (JS child fallback)", async () => {
    await writeFile(join(tmp.dir, "1-hit.txt"), "aaab\n");
    await writeFile(join(tmp.dir, "2-evil.txt"), "a".repeat(600));
    const grep = createGrepTool({ cwd: tmp.dir, regexBudgetMs: 1500 });
    const { value, ms, ticks } = await timed(() => grep.execute("1", { pattern: "a*(?=a)a*a*a*b", regex: true }));
    expect(ms).toBeLessThan(4000);
    expect(ticks).toBeGreaterThan(5);
    expect(value.isError).toBeUndefined();
    expect(textOf(value)).toContain("1-hit.txt:1: aaab");
    expect(textOf(value)).toContain("results are partial");
    expect(value.details).toMatchObject({ matches: 1, truncated: true });
  });

  test("with nothing found before the budget ran out, it does not claim there are no matches (JS child fallback)", async () => {
    await writeFile(join(tmp.dir, "evil.txt"), "a".repeat(600));
    const grep = createGrepTool({ cwd: tmp.dir, regexBudgetMs: 300 });
    const r = await grep.execute("1", { pattern: "a*(?=a)a*a*a*b", regex: true, path: "evil.txt" });
    expect(textOf(r)).not.toContain("No matches for");
    expect(textOf(r)).toContain("results are partial");
  });

  test("the regex process ends itself when the process that started it is gone", async () => {
    const gone = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await gone.exited;
    const script = join(import.meta.dir, "../../src/tools/grep-regex-child.ts");
    const noConfig = join(import.meta.dir, "../../scripts/empty-bunfig.toml");
    const child = Bun.spawn([process.execPath, "--no-env-file", `--config=${noConfig}`, "run", script, String(gone.pid)], {
      stdout: "ignore",
      ipc() {},
    });
    child.send({ source: "a*a*a*a*b", flags: "", text: "a".repeat(3000) });
    const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(4000).then(() => false)]);
    child.kill("SIGKILL");
    expect(ended).toBe(true);
    expectKilled(child);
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
