// F1-16 and review findings #7 (no regex on the main thread) and #19 (the rg backend filters exactly
// like the built-in walk). `rg` is played by a small stand-in script.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGrepTool } from "../../src/tools/search";
import { makeTmp, textOf } from "./helpers";

let tmp: { dir: string; cleanup: () => Promise<void> };
let bin: { dir: string; cleanup: () => Promise<void> };

beforeEach(async () => {
  tmp = await makeTmp();
  bin = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
  await bin.cleanup();
});

const put = async (rel: string, text: string) => {
  await mkdir(join(tmp.dir, rel, ".."), { recursive: true });
  await writeFile(join(tmp.dir, rel), text);
};

/** Milliseconds and event-loop ticks of a call: ticks stay near 0 when a regex holds the thread. */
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

describe("grep: regex never runs on the main thread (#7)", () => {
  test("linear-time Blood pkg/regex handles multiline x*y and ^(a+)+$ cleanly without blocking", async () => {
    await put("f.txt", `${"a".repeat(40)}!\n`);
    await put("g.txt", "x".repeat(400_000));
    const grep = createGrepTool({ cwd: tmp.dir });
    const r1 = await timed(() => grep.execute("1", { pattern: "^(a+)+$", regex: true, multiline: true, path: "f.txt" }));
    expect(r1.ms).toBeLessThan(200);
    expect(textOf(r1.value)).toContain("No matches for");
    const r2 = await timed(() => grep.execute("2", { pattern: "x*y", regex: true, multiline: true, path: "g.txt" }));
    expect(r2.ms).toBeLessThan(200);
    expect(textOf(r2.value)).toContain("No matches for");
  });

  test("a slow multiline regex is stopped by an abort while the event loop keeps running (JS child fallback)", async () => {
    await put("f.txt", `${"a".repeat(30)}!\n`);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 400);
    const grep = createGrepTool({ cwd: tmp.dir });
    const { value, ms, ticks } = await timed(() => grep.execute("1", { pattern: "^(a+(?=a))+$", regex: true, multiline: true }, abort.signal));
    expect(ms).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(10);
    expect(textOf(value)).toContain("cancelled");
  }, 60_000);

  test("a slow multiline regex runs out of the time budget (JS child fallback)", async () => {
    await put("f.txt", `${"a".repeat(30)}!\n`);
    const grep = createGrepTool({ cwd: tmp.dir, regexBudgetMs: 400 });
    const { value, ms, ticks } = await timed(() => grep.execute("1", { pattern: "^(a+(?=a))+$", regex: true, multiline: true }));
    expect(ms).toBeLessThan(5000);
    expect(ticks).toBeGreaterThan(5);
    expect(textOf(value)).toContain("results are partial");
  }, 60_000);
});

describe("grep modes (F1-16)", () => {
  test("a match 100k characters into a line is shown, for literal and regex", async () => {
    await put("long.js", `${"a".repeat(100_000)}NEEDLE42${"b".repeat(1000)}\n`);
    const grep = createGrepTool({ cwd: tmp.dir });
    for (const params of [{ pattern: "NEEDLE42" }, { pattern: "NEEDLE\\d+", regex: true }]) {
      const out = textOf(await grep.execute("1", params));
      expect(out).toStartWith("long.js:1: …");
      expect(out).toContain("NEEDLE42");
      expect(Buffer.byteLength(out)).toBeLessThan(700);
    }
  });

  test("context lines, files and count modes", async () => {
    await put("a.txt", "one\ntwo\nMARK\nfour\nfive\nMARK\n");
    await put("b.txt", "nothing\n");
    const grep = createGrepTool({ cwd: tmp.dir });
    expect(textOf(await grep.execute("1", { pattern: "MARK", context: 1 }))).toBe(
      "a.txt-2- two\na.txt:3: MARK\na.txt-4- four\na.txt-5- five\na.txt:6: MARK",
    );
    expect(textOf(await grep.execute("2", { pattern: "MARK", output: "files" }))).toBe("a.txt");
    expect(textOf(await grep.execute("3", { pattern: "MARK", output: "count" }))).toBe("a.txt:2");
  });

  test("multiline: the line where each match starts, and the number of matches", async () => {
    await put("a.ts", "x\nfunction f(\n  a,\n) {}\ny\nfunction g(\n) {}\n");
    const grep = createGrepTool({ cwd: tmp.dir });
    const params = { pattern: "function \\w\\([^)]*\\)", regex: true, multiline: true };
    expect(textOf(await grep.execute("1", params))).toBe("a.ts:2: function f(\na.ts:6: function g(");
    expect(textOf(await grep.execute("2", { ...params, output: "count" }))).toBe("a.ts:2");
    expect(textOf(await grep.execute("3", { ...params, output: "files" }))).toBe("a.ts");
  });

  test("$ matches before a CRLF, also multiline", async () => {
    await put("c.txt", "alpha\r\nbeta\r\n");
    const grep = createGrepTool({ cwd: tmp.dir });
    expect(textOf(await grep.execute("1", { pattern: "alpha$", regex: true, multiline: true }))).toBe("c.txt:1: alpha");
  });

  test("the byte limit still holds with long lines and context", async () => {
    await put("big.txt", Array.from({ length: 300 }, () => `MARK ${"z".repeat(500)}`).join("\n"));
    const r = await createGrepTool({ cwd: tmp.dir }).execute("1", { pattern: "MARK", context: 5 });
    expect(Buffer.byteLength(textOf(r))).toBeLessThan(17 * 1024);
    expect(r.details).toMatchObject({ truncated: true });
  });
});

/**
 * A stand-in `rg`: understands the flags grep passes, searches exactly the files it is given (as the
 * real one does with explicit paths, ignore rules and globs or not) and logs its arguments.
 */
async function fakeRg(mode: "match" | "fail" | "hang" = "match"): Promise<{ path: string; argsOf: () => Promise<string[][]> }> {
  const path = join(bin.dir, "rg");
  const log = join(bin.dir, "rg-args.jsonl");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (${JSON.stringify(mode)} === "fail") process.exit(2);
if (${JSON.stringify(mode)} === "hang") { setInterval(() => {}, 1000); }
else {
  const sep = args.indexOf("--");
  const files = args.slice(sep + 1);
  const pattern = args[args.indexOf("-e") + 1];
  const fold = args.includes("-i");
  const re = args.includes("-F") ? undefined : new RegExp(pattern, fold ? "i" : "");
  let any = false;
  const emit = (type, data) => process.stdout.write(JSON.stringify({ type, data }) + "\\n");
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\\n");
    if (lines.at(-1) === "") lines.pop();
    lines.forEach((raw, i) => {
      const line = raw.replace(/\\r$/, "");
      let at = -1;
      if (re) { const m = re.exec(line); if (m) at = m.index; }
      else at = fold ? line.toLowerCase().indexOf(pattern.toLowerCase()) : line.indexOf(pattern);
      if (at < 0) return;
      any = true;
      const start = Buffer.byteLength(line.slice(0, at));
      emit("match", { path: { text: file }, lines: { text: raw + "\\n" }, line_number: i + 1, submatches: [{ start, end: start + 1 }] });
    });
  }
  emit("summary", {});
  process.exit(any ? 0 : 1);
}
`;
  await writeFile(path, script);
  await chmod(path, 0o755);
  return {
    path,
    argsOf: async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]),
  };
}

async function secretTree(): Promise<void> {
  await put(".env", "DB_PASSWORD=fake-1\nMARK=1\n");
  await put("server.pem", "-----BEGIN FAKE KEY-----\nMARK=1\n");
  await put(".npmrc", "//registry/:_authToken=fake-token\nMARK=1\n");
  await put(".karsa/config.toml", 'api_key = "fake-karsa-key"\nMARK=1\n');
  await put(".git/config", "url = https://user:fake-git-token@host/x.git\nMARK=1\n");
  await put("node_modules/m.js", "MARK=1\n");
  await put("dist/out.js", "MARK=1\n");
  await put(".gitignore", "ignored.txt\n");
  await put("ignored.txt", "MARK=1\n");
  await put("app.txt", "before\nMARK=1\nafter\n");
  await put("src/deep.txt", "MARK=1\n");
}

describe("grep with [search] backend = auto (#19)", () => {
  const variants = [
    { pattern: "MARK", context: 2 },
    { pattern: "MARK", include: "**" },
    { pattern: "MARK", include: "*.pem" },
    { pattern: "mark", caseSensitive: false, output: "count" as const },
    { pattern: "MA.K", regex: true, output: "files" as const },
  ];

  test("the same result as the built-in search: secrets, the Karsa home, skipped folders and ignores", async () => {
    await secretTree();
    const rg = await fakeRg();
    const auto = createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path });
    const builtin = createGrepTool({ cwd: tmp.dir });
    for (const params of variants) {
      const a = await auto.execute("1", params);
      expect(textOf(a)).toBe(textOf(await builtin.execute("2", params)));
      expect(textOf(a)).not.toContain("fake");
    }
    // What rg was asked to read never includes a file the built-in walk leaves out.
    const passed = (await rg.argsOf()).flatMap((args) => args.slice(args.indexOf("--") + 1));
    expect(passed.length).toBeGreaterThan(0);
    for (const file of passed) expect(file).not.toMatch(/\.env|\.pem|\.npmrc|\.karsa|\.git\/|node_modules|dist|ignored\.txt/);
    expect((await rg.argsOf())[0]).toContain("--no-config");
  });

  test("auto reports that rg answered; without rg it falls back to the built-in search", async () => {
    await put("app.txt", "MARK\n");
    const rg = await fakeRg();
    const found = await createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path }).execute("1", { pattern: "MARK" });
    expect(found.details).toMatchObject({ backend: "rg" });
    const none = await createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: join(bin.dir, "no-such-rg") }).execute("2", { pattern: "MARK" });
    expect(textOf(none)).toBe("app.txt:1: MARK");
    expect(none.details).not.toHaveProperty("backend");
  });

  test("an rg error (another regex dialect) falls back to the built-in search", async () => {
    await put("app.txt", "MARK\n");
    const rg = await fakeRg("fail");
    const r = await createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path }).execute("1", { pattern: "M(?=ARK)", regex: true });
    expect(textOf(r)).toBe("app.txt:1: MARK");
  });

  test("an abort kills a hanging rg", async () => {
    await put("app.txt", "MARK\n");
    const rg = await fakeRg("hang");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    const { value, ms } = await timed(() =>
      createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path }).execute("1", { pattern: "MARK" }, abort.signal),
    );
    expect(ms).toBeLessThan(3000);
    expect(textOf(value)).toContain("cancelled");
  });

  test("the time budget applies to rg too", async () => {
    await put("app.txt", "MARK\n");
    const rg = await fakeRg("hang");
    const { value, ms } = await timed(() =>
      createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path, regexBudgetMs: 400 }).execute("1", { pattern: "MARK" }),
    );
    expect(ms).toBeLessThan(3000);
    expect(textOf(value)).toContain("results are partial");
  });

  test("a single file path is searched the same way", async () => {
    await put("app.txt", "x\nMARK\n");
    const rg = await fakeRg();
    const r = await createGrepTool({ cwd: tmp.dir, backend: "auto", rgPath: rg.path }).execute("1", { pattern: "MARK", path: "app.txt" });
    expect(textOf(r)).toBe(`${join(tmp.dir, "app.txt")}:2: MARK`);
  });
});
