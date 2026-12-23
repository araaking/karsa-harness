// F2-14: one deterministic ranker for `tool_search` and `history`.

import { describe, expect, test } from "bun:test";
import { rankBm25, tokenize, type RankDoc } from "../../src/shared/bm25";

const doc = (id: string, title: string, body: string): RankDoc<string> => ({ id, title, body, payload: id });
const docs = [
  doc("b", "issue list", "list the open issues of a repository"),
  doc("a", "issue list", "list the open issues of a repository"),
  doc("c", "create_issue", "open a new issue"),
  doc("d", "weather", "forecast for a city"),
];

describe("BM25 ranking", () => {
  test("is deterministic, ties by id, whatever the input order", () => {
    const first = rankBm25(docs, "list issues").map((h) => h.id);
    expect(rankBm25([...docs].reverse(), "list issues").map((h) => h.id)).toEqual(first);
    expect(first.slice(0, 2)).toEqual(["a", "b"]);
    expect(first).not.toContain("d");
  });

  test("splits identifiers, honours the limit and returns nothing for no match", () => {
    expect(tokenize("create_issue getX-y")).toEqual(["create", "issue", "getx", "y"]);
    expect(rankBm25(docs, "issue", { limit: 1 })).toHaveLength(1);
    expect(rankBm25(docs, "zzz")).toEqual([]);
    expect(rankBm25(docs, "   ")).toEqual([]);
  });
});
