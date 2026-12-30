// Integration and TS-parity verification for Blood WASM search engines (`glob`, `gitignore`, `outline`, `grep`).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitignorePatterns } from "../../src/shared/gitignore";
import { compileGlob, compileWildcard, disposeMatcher } from "../../src/shared/glob";
import { compileWasmRegex, isSearchWasmAvailable, setSearchWasmTestConfig } from "../../src/shared/search-wasm";
import { extractOutline, formatOutlineFooter } from "../../src/tools/outline";
import { createGlobTool, createGrepTool } from "../../src/tools/search";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  setSearchWasmTestConfig({});
  tmp = await makeTmp();
});
afterEach(async () => {
  setSearchWasmTestConfig({});
  await tmp.cleanup();
});

describe("Blood WASM search parity & fallback", () => {
  test("Blood search WASM artifact is built and active", () => {
    expect(isSearchWasmAvailable()).toBe(true);
  });

  test("compileGlob & compileWildcard match identically in WASM and TS fallback", () => {
    const globCases: [string, string[]][] = [
      ["src/**/*.{ts,tsx}", ["src/a.ts", "src/x/y/z.tsx", "src/a.js", "a.ts"]],
      ["**/bar.ts", ["bar.ts", "src/bar.ts", "src/xbar.ts", "a/b/bar.ts"]],
      ["file[a-c]?.txt", ["filea1.txt", "filec_.txt", "filed1.txt", "filea/1.txt"]],
      ["[!0-9]*.md", ["a.md", "9.md", "/.md"]],
      ["[z-a].txt", ["a.txt", "z.txt", "[z-a].txt"]],
      ["[unclosed", ["[unclosed", "u"]],
      ["{a,{b,c}}", ["{a,{b,c}}", "a", "b"]],
      ["src\\sub\\*.ts", ["src/sub/a.ts", "src\\sub\\a.ts"]],
      ["emoji-??.txt", ["emoji-🚀.txt", "emoji-a.txt", "emoji-ab.txt"]],
    ];
    for (const [pat, texts] of globCases) {
      setSearchWasmTestConfig({});
      const wasmMatcher = compileGlob(pat);
      setSearchWasmTestConfig({ forceFallback: true });
      const tsMatcher = compileGlob(pat);
      for (const text of texts) {
        expect([pat, text, wasmMatcher(text)]).toEqual([pat, text, tsMatcher(text)]);
      }
      disposeMatcher(wasmMatcher);
    }

    const wcCases: [string, boolean, string[]][] = [
      ["Ünïcode*", true, ["ünïCODE!", "Ünïcode", "unicode"]],
      ["K*", true, ["kelvin", "KELVIN", "\u212Aelvin"]],
      ["ß*", true, ["ßa", "SSa", "ssa"]],
      ["a*b\\c", true, ["AxxB\\c", "a/b/c"]],
    ];
    for (const [pat, icase, texts] of wcCases) {
      setSearchWasmTestConfig({});
      const wasmWc = compileWildcard(pat, icase);
      setSearchWasmTestConfig({ forceFallback: true });
      const tsWc = compileWildcard(pat, icase);
      for (const text of texts) {
        expect([pat, text, wasmWc(text)]).toEqual([pat, text, tsWc(text)]);
      }
      disposeMatcher(wasmWc);
    }
  });

  test("gitignorePatterns matches identically in WASM and TS fallback", () => {
    const sample = "# comment\n\n!negated\n  dist/  \r\n/build\na/b\n//\n\t*.log\r\n";
    setSearchWasmTestConfig({});
    const wasmRules = gitignorePatterns(sample);
    setSearchWasmTestConfig({ forceFallback: true });
    const tsRules = gitignorePatterns(sample);
    expect(wasmRules).toEqual(tsRules);
  });

  test("extractOutline matches TS fallback across TS/JS, Python, Go, Rust", () => {
    const cases: [string, string, number?, number?][] = [
      [
        "a.ts",
        "export default abstract class A {}\ninterface B {}\nexport type C = number\nexport type NoEq\nenum D {}\nexport default async function* gen() {}\nexport const X = 1\nexport let Y = 2\n",
      ],
      ["b.py", "class Py:\n    async def run(self):\n        pass\n"],
      ["c.go", "type S struct {}\nfunc (s *S) Run() {}\nfunc () bad() {}\n  func indented() {}\n"],
      ["d.rs", "pub(crate) struct St {}\npub enum En {}\npub trait Tr {}\nimpl<T> Tr for St<T> {}\npub async fn f() {}\n"],
      ["e.txt", "class Ignored {}\n"],
      ["cap.ts", "export function f1() {}\nexport function f2() {}\nexport function f3() {}\n", 2, 1],
    ];
    for (const [file, text, maxSyms, after] of cases) {
      setSearchWasmTestConfig({});
      const wasmOut = extractOutline(file, text, maxSyms, after);
      setSearchWasmTestConfig({ forceFallback: true });
      const tsOut = extractOutline(file, text, maxSyms, after);
      expect(wasmOut).toEqual(tsOut);
      expect(formatOutlineFooter(wasmOut)).toBe(formatOutlineFooter(tsOut));
    }
  });

  test("grep literal and regex preserve UTF-16 columns on long lines, CRLF multiline, and fallback modes", async () => {
    const longEmoji = `${"🚀".repeat(200)}NEEDLE${"z".repeat(400)}`;
    await writeFile(join(tmp.dir, "unicode.txt"), `${longEmoji}\nalpha\r\nbeta\r\n`);
    await writeFile(join(tmp.dir, "case.txt"), "Ünïcode MATCH\n");
    await writeFile(join(tmp.dir, "target.txt"), "symlink-secret\n");
    await mkdir(join(tmp.dir, "sub"), { recursive: true });
    await symlink(join(tmp.dir, "target.txt"), join(tmp.dir, "sub", "link.txt")).catch(() => {});

    const queries = [
      { pattern: "NEEDLE" },
      { pattern: "NEEDLE", regex: true },
      { pattern: "ünïcode", caseSensitive: false },
      { pattern: "ünïcode", regex: true, caseSensitive: false },
      { pattern: "alpha$", regex: true, multiline: true },
      { pattern: "al(?=pha)", regex: true },
      { pattern: "NEEDLE", output: "count" as const },
      { pattern: "NEEDLE", output: "files" as const },
    ];
    for (const q of queries) {
      setSearchWasmTestConfig({});
      const wasmRes = await createGrepTool({ cwd: tmp.dir }).execute("1", q);
      setSearchWasmTestConfig({ forceFallback: true });
      const tsRes = await createGrepTool({ cwd: tmp.dir }).execute("2", q);
      expect(textOf(wasmRes)).toBe(textOf(tsRes));
    }

    // Symlinks must not be followed by glob or grep
    setSearchWasmTestConfig({});
    const globRes = await createGlobTool({ cwd: tmp.dir }).execute("1", { pattern: "**/link.txt" });
    expect(textOf(globRes)).toContain("No files match");
  });

  test("zero-width multiline regexes terminate cleanly and bracket set ops match JS fallback", async () => {
    for (const pat of ["a*?", "x*", "^$", "^"]) {
      const cr = compileWasmRegex(pat, true, true);
      expect(cr).toBeDefined();
      const hits = cr!.matchBytes(Buffer.from("xxa\n\nb\n"));
      expect(hits).toBeDefined();
      cr!.close();
    }
    expect(compileWasmRegex("a*?", true, true)!.matchBytes(Buffer.from("xxa"))?.map((h) => [h.line, h.column()])).toEqual([[0, 0]]);
    for (const pat of ["[a&&b]", "[[a]]", "[a~~b]", "[a--b]"]) {
      expect(compileWasmRegex(pat, true, false)).toBeUndefined();
    }

    await writeFile(join(tmp.dir, "ops.txt"), "&\na\nb\n[]\n~\n-\n");
    for (const pat of ["[a&&b]", "[[a]]", "[a~~b]", "[a--b]", "a*?", "x*", "^$", "^"]) {
      setSearchWasmTestConfig({});
      const wasmRes = await createGrepTool({ cwd: tmp.dir }).execute("1", { path: "ops.txt", pattern: pat, regex: true, multiline: true });
      setSearchWasmTestConfig({ forceFallback: true });
      const tsRes = await createGrepTool({ cwd: tmp.dir }).execute("2", { path: "ops.txt", pattern: pat, regex: true, multiline: true });
      expect([pat, textOf(wasmRes)]).toEqual([pat, textOf(tsRes)]);
    }
  });

  test("falls back cleanly if WASM file path is missing", async () => {
    setSearchWasmTestConfig({ path: join(tmp.dir, "does-not-exist.wasm") });
    expect(isSearchWasmAvailable()).toBe(false);
    expect(compileGlob("src/**/*.ts")("src/a/b.ts")).toBe(true);
    expect(gitignorePatterns("dist/\n")).toEqual([{ line: "dist/", pattern: "dist", anchored: false, dirOnly: true }]);
    expect(extractOutline("x.ts", "export function ok() {}")).toEqual([{ name: "ok", kind: "fn", line: 1 }]);
    await writeFile(join(tmp.dir, "x.ts"), "export function ok() {}\n");
    const r = await createGrepTool({ cwd: tmp.dir }).execute("1", { pattern: "ok", regex: true });
    expect(textOf(r)).toContain("x.ts:1: export function ok() {}");
  });

  test("WASM is loaded lazily only when a search/glob/outline function runs, never at import time", async () => {
    const modPath = join(import.meta.dir, "../../src/tools/search.ts");
    const globPath = join(import.meta.dir, "../../src/shared/glob.ts");
    const probe = `
      let compiles = 0;
      const OrigMod = WebAssembly.Module;
      WebAssembly.Module = class extends OrigMod {
        constructor(bytes) { compiles++; super(bytes); }
      };
      const { createGrepTool } = await import(${JSON.stringify(modPath)});
      const { compileGlob } = await import(${JSON.stringify(globPath)});
      const tool = createGrepTool({ cwd: process.cwd() });
      const before = compiles;
      const m = compileGlob("?.t[s]");
      const after = compiles;
      if (before !== 0 || after !== 1 || !m("a.ts") || !tool) process.exit(1);
    `;
    const proc = Bun.spawn([process.execPath, "-e", probe], { stdout: "ignore", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
  });

  test("a walk tests each entry once per ignore rule, and plain rules never enter WASM", async () => {
    const depth = ["one", "two", "three", "four"];
    const deep = join(tmp.dir, "walk", ...depth);
    await mkdir(deep, { recursive: true });
    for (let i = 0; i < 25; i++) await writeFile(join(deep, `f${i}.ts`), "needle\n");
    const walked = async (rules: string[]): Promise<number> => {
      await writeFile(join(tmp.dir, "walk", ".gitignore"), rules.join("\n"));
      let calls = 0;
      const Real = WebAssembly.Instance;
      WebAssembly.Instance = function (mod: WebAssembly.Module) {
        const exports = { ...new Real(mod, {}).exports } as Record<string, unknown>;
        const match = exports.bsrch_glob_match as (...a: unknown[]) => number;
        exports.bsrch_glob_match = (...a: unknown[]) => (calls++, match(...a));
        return { exports };
      } as unknown as typeof WebAssembly.Instance;
      try {
        setSearchWasmTestConfig({});
        const r = await createGrepTool({ cwd: join(tmp.dir, "walk") }).execute("1", { pattern: "needle", output: "files" });
        expect(textOf(r).split("\n")).toHaveLength(25);
      } finally {
        WebAssembly.Instance = Real;
        setSearchWasmTestConfig({});
      }
      return calls;
    };
    expect(await walked(["*.log", "dist", "/out", "docs/build", "tmp/"])).toBe(0);
    const entries = depth.length + 25 + 1; // the .gitignore itself too
    const calls = await walked(["x?.log", "[ab]c", "docs/*/x"]);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(entries * 3);
  });
});
