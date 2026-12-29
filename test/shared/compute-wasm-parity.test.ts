import { afterEach, describe, expect, test } from "bun:test";
import { rankBm25, tokenize, type RankDoc } from "../../src/shared/bm25";
import { getComputeWasmStateForTest, setComputeWasmEnabledForTest } from "../../src/shared/compute-wasm";

afterEach(() => {
  setComputeWasmEnabledForTest(true);
});

describe("compute WASM loader & fallback", () => {
  test("loads lazily on first call and falls back cleanly when disabled or missing", () => {
    setComputeWasmEnabledForTest(true);
    expect(getComputeWasmStateForTest()).toBe("unloaded");
    expect(tokenize("create_issue getX-y")).toEqual(["create", "issue", "getx", "y"]);
    expect(getComputeWasmStateForTest()).toBe("ready");

    setComputeWasmEnabledForTest(true, "/nonexistent/path/karsa_compute.wasm");
    expect(getComputeWasmStateForTest()).toBe("unloaded");
    expect(tokenize("create_issue getX-y")).toEqual(["create", "issue", "getx", "y"]);
    expect(getComputeWasmStateForTest()).toBe("unavailable");

    setComputeWasmEnabledForTest(false);
    expect(tokenize("create_issue getX-y")).toEqual(["create", "issue", "getx", "y"]);
  });
});

describe("compute WASM parity: bm25", () => {
  test("tokenize matches TS Intl.Segmenter across punctuation, identifiers, and Unicode", () => {
    const samples = [
      "",
      "   ",
      "create_issue getX-y",
      "v1.2.3 foo.bar don't 1,000 foo::bar",
      "a_b.c a1_b2 foo.bar. .foo 1.a a.1",
      "café naïve 🚀hello",
      "--- ___ a_b_ _foo",
      "中文测试 search_engine",
      "한국어 테스트 search",
      "カタカナ ﾃｽﾄ བོད་ཡིག 𠀀",
    ];
    for (const s of samples) {
      setComputeWasmEnabledForTest(true);
      const w = tokenize(s);
      setComputeWasmEnabledForTest(false);
      const t = tokenize(s);
      expect(w).toEqual(t);
    }
  });

  test("rankBm25 matches TS across deterministic ties, exact bonuses, limits, and astral IDs", () => {
    const docs: RankDoc<{ idx: number }>[] = [
      { id: "b", title: "issue list", body: "list the open issues of a repository", payload: { idx: 0 } },
      { id: "a", title: "issue list", body: "list the open issues of a repository", payload: { idx: 1 } },
      { id: "🚀", title: "rocket tool", body: "launch rocket issue", payload: { idx: 2 } },
      { id: "\uE000", title: "rocket tool", body: "launch rocket issue", payload: { idx: 3 } },
      { id: "c", title: "create_issue", body: "open a new issue café", payload: { idx: 4 } },
      { id: "d", title: "weather", body: "forecast for a city", payload: { idx: 5 } },
    ];
    for (const query of ["list issues", "issue list", "rocket", "café", "create", "zzz", "   "]) {
      for (const opts of [{}, { limit: 2 }, { limit: 0 }, { titleWeight: 5, exactTitleBonus: 10 }]) {
        setComputeWasmEnabledForTest(true);
        const w = rankBm25(docs, query, opts);
        setComputeWasmEnabledForTest(false);
        const t = rankBm25(docs, query, opts);
        expect(w.map((h) => h.id)).toEqual(t.map((h) => h.id));
        expect(w.map((h) => h.payload)).toEqual(t.map((h) => h.payload));
        expect(w.length).toBe(t.length);
        for (let i = 0; i < w.length; i++) {
          expect(w[i]!.score).toBeCloseTo(t[i]!.score, 12);
        }
      }
    }
  });
});
