import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEditTool } from "../../src/tools/edit";
import { foldTypographic, matchEdit } from "../../src/tools/edit-match";
import { makeTmp } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

/** Deterministic generator (mulberry32): the same seed always yields the same cases. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const int = (r: () => number, n: number) => Math.floor(r() * n);

/** Lines with unique tokens, random endings (LF / CRLF), optional BOM. */
function genFile(r: () => number, tag: string): { text: string; lines: string[]; endings: string[]; bom: boolean } {
  const n = 3 + int(r, 12);
  const lines: string[] = [];
  const endings: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`${"  ".repeat(int(r, 3))}tok_${tag}_${i}_${int(r, 1000)}(${pick(r, ["a", "b b", "x=1", ""])})`);
    endings.push(pick(r, ["\n", "\r\n"]));
  }
  const bom = r() < 0.3;
  const text = (bom ? "\uFEFF" : "") + lines.map((l, i) => l + endings[i]).join("");
  return { text, lines, endings, bom };
}

describe("edit engine properties", () => {
  test("a unique exact edit changes only its own bytes (mixed endings, BOM)", async () => {
    const r = rng(1);
    for (let c = 0; c < 60; c++) {
      const f = genFile(r, `c${c}`);
      const k = int(r, f.lines.length);
      const token = f.lines[k]!.trim().split("(")[0]!;
      const path = join(tmp.dir, `p${c}.txt`);
      await writeFile(path, f.text);
      const res = await createEditTool({ cwd: tmp.dir }).execute("1", { path, oldText: token, newText: "REPLACED" });
      expect(res.isError).toBeUndefined();
      expect(await readFile(path, "utf8")).toBe(f.text.replace(token, "REPLACED"));
    }
  });

  test("multi-line edits keep the matched region's own line endings and everything else byte-identical", async () => {
    const r = rng(2);
    for (let c = 0; c < 60; c++) {
      const f = genFile(r, `m${c}`);
      const k = int(r, f.lines.length - 1);
      const body = f.text.replace(/^\uFEFF/, "");
      // region = lines k..k+1 in the file's original bytes
      const before = f.lines.slice(0, k).map((l, i) => l + f.endings[i]).join("");
      const region = f.lines[k]! + f.endings[k]! + f.lines[k + 1]!;
      const after = f.endings[k + 1]! + f.lines.slice(k + 2).map((l, i) => l + f.endings[k + 2 + i]).join("");
      expect(before + region + after).toBe(body);
      const path = join(tmp.dir, `q${c}.txt`);
      await writeFile(path, f.text);
      // oldText written with LF only: matches through the lf tier
      const oldLF = region.replace(/\r\n/g, "\n");
      const res = await createEditTool({ cwd: tmp.dir }).execute("1", { path, oldText: oldLF, newText: "ONE" });
      expect(res.isError).toBeUndefined();
      expect(await readFile(path, "utf8")).toBe((f.bom ? "\uFEFF" : "") + before + "ONE" + after);
    }
  });

  test("matchEdit offsets address the ORIGINAL content in every tier", () => {
    const r = rng(3);
    for (let c = 0; c < 80; c++) {
      const f = genFile(r, `o${c}`);
      const body = f.text.replace(/^\uFEFF/, "");
      const k = int(r, f.lines.length);
      const lineStart = f.lines.slice(0, k).reduce((n, l, i) => n + l.length + f.endings[i]!.length, 0);
      const lineText = f.lines[k]!;
      // exact
      const ex = matchEdit(body, lineText.trim())[0]!;
      expect(ex.ok && ex.tier === "exact" && body.slice(ex.start, ex.end) === lineText.trim()).toBe(true);
      // lf: a two-line oldText given with LF endings
      if (k + 1 < f.lines.length) {
        const two = lineText + "\n" + f.lines[k + 1]!;
        const m = matchEdit(body, two)[0]!;
        expect(m.ok).toBe(true);
        if (m.ok) {
          expect(m.start).toBe(lineStart);
          expect(body.slice(m.start, m.end).replace(/\r\n/g, "\n")).toBe(two);
          expect(m.startLine).toBe(k + 1);
        }
      }
      // trailing-ws: model added spaces at the end of the line
      const tw = matchEdit(body, lineText + "   ")[0]!;
      expect(tw.ok).toBe(true);
      if (tw.ok) {
        expect(tw.start).toBe(lineStart);
        expect(["exact", "trailing-ws"]).toContain(tw.tier);
      }
      // indent: model got the indentation wrong
      const ind = matchEdit(body, "\t\t" + lineText.trim())[0]!;
      if (ind.ok) {
        expect(ind.start).toBe(lineStart);
        expect(body.slice(ind.start, ind.end).trim()).toBe(lineText.trim());
      }
    }
  });

  test("typographic folding is 1:1 so offsets survive", () => {
    const r = rng(4);
    const chars = ["\u2018", "\u2019", "\u201C", "\u201D", "\u2013", "\u2014", "\u00A0", "\u3000", "a", "b", " ", "\n"];
    for (let c = 0; c < 100; c++) {
      let s = "";
      for (let i = 0; i < 30; i++) s += pick(r, chars);
      expect(foldTypographic(s).length).toBe(s.length);
      const start = int(r, 15);
      const sub = s.slice(start, start + 8);
      const folded = sub.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/[\u00A0\u3000]/g, " ");
      expect(foldTypographic(sub)).toBe(folded);
    }
  });

  test("never a silent wrong replacement: two hits are always an error, in any tier", () => {
    const r = rng(5);
    for (let c = 0; c < 60; c++) {
      const word = `w${int(r, 1000)}`;
      const variants = [
        [`${word}`, `${word}`],
        [`  ${word}`, `\t${word}`],
        [`${word}  `, `${word}`],
        [`\u201C${word}\u201D`, `"${word}"`],
      ] as const;
      const [a, b] = pick(r, variants);
      const eol = pick(r, ["\n", "\r\n"]);
      const content = `head${eol}${a}${eol}mid${eol}${a}${eol}tail${eol}`;
      const m = matchEdit(content, b);
      expect(m).toHaveLength(1);
      expect(m[0]!.ok).toBe(false);
      if (!m[0]!.ok && m[0]!.reason === "ambiguous") expect(m[0]!.lines.length).toBeGreaterThanOrEqual(2);
    }
  });

  test("replaceAll replaces every non-overlapping exact occurrence, like split/join", async () => {
    const r = rng(6);
    for (let c = 0; c < 40; c++) {
      const parts = Array.from({ length: 2 + int(r, 6) }, (_, i) => `seg${i}`);
      const sep = pick(r, ["foo", "ba", "_x_"]);
      const text = parts.join(sep) + "\n";
      const path = join(tmp.dir, `r${c}.txt`);
      await writeFile(path, text);
      const res = await createEditTool({ cwd: tmp.dir }).execute("1", { path, oldText: sep, newText: "<>", replaceAll: true });
      expect(res.isError).toBeUndefined();
      expect(await readFile(path, "utf8")).toBe(text.split(sep).join("<>"));
    }
  });
});
