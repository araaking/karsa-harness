import { afterEach, describe, expect, test } from "bun:test";
import { setComputeWasmEnabledForTest } from "../../src/shared/compute-wasm";
import { foldTypographic, matchEdit, replacementFor } from "../../src/tools/edit-match";
import { buildPatchDiff, buildUnifiedDiff, type DiffFile } from "../../src/tools/unified-diff";

afterEach(() => {
  setComputeWasmEnabledForTest(true);
});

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

describe("compute WASM parity: edit-match", () => {
  test("WASM and TS fallback match across all 5 tiers, emojis, CRLF, and hints", () => {
    const r = rng(101);
    const frags = [
      "alpha",
      "beta",
      "  gamma()",
      "\tgamma()",
      "say \u201Chi\u201D",
      'say "hi"',
      "a\u00A0b \u2014 c",
      "🚀 emoji line",
      "trail  ",
      "café",
      "",
    ];
    for (let c = 0; c < 120; c++) {
      const nLines = 2 + int(r, 12);
      let content = "";
      for (let i = 0; i < nLines; i++) {
        content += pick(r, frags) + pick(r, ["\n", "\r\n"]);
      }
      const oldText =
        c % 5 === 0
          ? ""
          : pick(r, frags) + (r() < 0.4 ? pick(r, ["\n", "\r\n"]) + pick(r, frags) : "");
      const replaceAll = r() < 0.35;

      setComputeWasmEnabledForTest(true);
      const wasmRes = matchEdit(content, oldText, { replaceAll });
      const wasmFold = foldTypographic(content);

      setComputeWasmEnabledForTest(false);
      const tsRes = matchEdit(content, oldText, { replaceAll });
      const tsFold = foldTypographic(content);

      expect(wasmFold).toBe(tsFold);
      expect(wasmRes).toEqual(tsRes);

      if (wasmRes[0]?.ok) {
        const newText = "\n\t  replaced()\n\t  line2\n";
        setComputeWasmEnabledForTest(true);
        const wRep = replacementFor(newText, wasmRes[0]);
        setComputeWasmEnabledForTest(false);
        const tRep = replacementFor(newText, tsRes[0] as Extract<(typeof tsRes)[number], { ok: true }>);
        expect(wRep).toBe(tRep);
      }
    }
  });

  test("reindentLines parity for equal, deeper, shallower, and tab-vs-space", () => {
    const cases: [string, string, string][] = [
      ["  a();\n  b();\n", "  a();\n  b();", "  c();\n  d();"],
      ["    a();\n    b();\n", "  a();\n  b();", "  c();\n\n    d();"],
      ["  a();\n  b();\n", "    a();\n    b();", "    c();\n\n  d();"],
      ["\ta();\n\tb();\n", "    a();\n    b();", "    c();\n    d();"],
    ];
    for (const [content, oldText, newText] of cases) {
      setComputeWasmEnabledForTest(true);
      const wm = matchEdit(content, oldText);
      const wr = wm[0]?.ok ? replacementFor(newText, wm[0]) : "";
      setComputeWasmEnabledForTest(false);
      const tm = matchEdit(content, oldText);
      const tr = tm[0]?.ok ? replacementFor(newText, tm[0]) : "";
      expect(wm).toEqual(tm);
      expect(wr).toBe(tr);
    }
  });
});

describe("compute WASM parity: unified-diff", () => {
  test("WASM and TS fallback match for single-file, multi-file, truncation, capLine, and redact callback", () => {
    const r = rng(202);
    const linesPool = ["alpha", "beta 🚀", "gamma", "delta", "epsilon", "x".repeat(2200) + "TAIL", "secret-token-xyz"];
    for (let c = 0; c < 60; c++) {
      const fileCount = 1 + int(r, 4);
      const files: DiffFile[] = [];
      for (let f = 0; f < fileCount; f++) {
        const na = int(r, 18);
        const nb = int(r, 18);
        const aLines = Array.from({ length: na }, () => pick(r, linesPool));
        const bLines = Array.from({ length: nb }, () => pick(r, linesPool));
        const eolA = pick(r, ["\n", "\r\n"]);
        const eolB = pick(r, ["\n", "\r\n"]);
        const created = r() < 0.15;
        const deleted = !created && r() < 0.15;
        files.push({
          label: `file_${f}\x1b[31m.ts`,
          oldText: created ? "" : aLines.join(eolA) + (na > 0 && r() < 0.8 ? eolA : ""),
          newText: deleted ? "" : bLines.join(eolB) + (nb > 0 && r() < 0.8 ? eolB : ""),
          created,
          deleted,
          ...(r() < 0.1 ? { note: "(note)" } : {}),
        });
      }
      const maxLines = pick(r, [10, 14, 24, 50, 200]);
      const contextLines = pick(r, [0, 1, 3]);
      const useRedact = r() < 0.5;
      const redact = useRedact ? (s: string) => s.split("secret-token-xyz").join("[MASKED]") : undefined;

      setComputeWasmEnabledForTest(true);
      const wRes = buildPatchDiff(files, { maxLines, contextLines, redact });
      setComputeWasmEnabledForTest(false);
      const tRes = buildPatchDiff(files, { maxLines, contextLines, redact });

      expect(wRes).toEqual(tRes);
    }

    // Exercise MAX_EDIT_DISTANCE (> 2000) fallback path
    const bigA = Array.from({ length: 1200 }, (_, i) => `old_${i}`).join("\n") + "\n";
    const bigB = Array.from({ length: 1200 }, (_, i) => `new_${i}`).join("\n") + "\n";
    setComputeWasmEnabledForTest(true);
    const wBig = buildUnifiedDiff("big.txt", bigA, bigB, { maxLines: 40 });
    setComputeWasmEnabledForTest(false);
    const tBig = buildUnifiedDiff("big.txt", bigA, bigB, { maxLines: 40 });
    expect(wBig).toEqual(tBig);
  });
});
