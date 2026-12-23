// The matcher behind `/model <text>` and the picker: fuzzy, ranked, with `@` filters.

import { describe, expect, test } from "bun:test";
import { searchModels, type Searchable } from "../../src/cli/session/model-search";

const item = (id: string, provider: string): Searchable => ({ id, provider });
const ids = (items: Searchable[], query: string) => searchModels(items, query).map((m) => m.item.id);

const CATALOG = [
  item("anthropic/claude-opus-4-6", "OpenRouter"),
  item("anthropic/claude-sonnet-4-5", "OpenRouter"),
  item("deepseek/deepseek-v4-flash", "OpenRouter"),
  item("claude-sonnet-5", "Anthropic"),
  item("claude-opus-4-5", "Anthropic"),
  item("deepseek-flash", "DeepSeek"),
  item("gpt-4o", "OpenAI"),
];

describe("searchModels", () => {
  test("a subsequence finds it", () => {
    expect(ids(CATALOG, "sonet")).toEqual(["anthropic/claude-sonnet-4-5", "claude-sonnet-5"]);
    expect(ids(CATALOG, "gpt4o")).toEqual(["gpt-4o"]);
    expect(ids(CATALOG, "zzz")).toEqual([]);
    expect(ids(CATALOG, "")).toEqual(CATALOG.map((m) => m.id));
  });

  test("ranks exact, then prefix, then substring, then fuzzy", () => {
    const list = ["o-p-u-s-x", "my-opus", "opus-mini", "vendor/opus", "opus"].map((id) => item(id, "P"));
    // `vendor/opus` is called `opus` once its vendor is taken off: as exact as the id itself.
    expect(ids(list, "opus")).toEqual(["vendor/opus", "opus", "opus-mini", "my-opus", "o-p-u-s-x"]);
  });

  test("provider and vendor match too, behind a match of the model itself", () => {
    expect(ids(CATALOG, "openai")).toEqual(["gpt-4o"]);
    expect(ids(CATALOG, "deepseek")).toEqual(["deepseek/deepseek-v4-flash", "deepseek-flash"]);
  });

  test("@ narrows to a provider or a vendor, with other words", () => {
    expect(ids(CATALOG, "@anthropic opus")).toEqual(["anthropic/claude-opus-4-6", "claude-opus-4-5"]);
    expect(ids(CATALOG, "@deepseek flash")).toEqual(["deepseek/deepseek-v4-flash", "deepseek-flash"]);
    expect(ids(CATALOG, "@openrouter @anthropic sonnet")).toEqual(["anthropic/claude-sonnet-4-5"]);
    expect(ids(CATALOG, "@openai")).toEqual(["gpt-4o"]);
    expect(ids(CATALOG, "@nobody opus")).toEqual([]);
  });

  test("several words must all match", () => {
    expect(ids(CATALOG, "claude 5 sonnet")).toEqual(["anthropic/claude-sonnet-4-5", "claude-sonnet-5"]);
  });

  test("a loose match with other version numbers is never taken for the one meant", () => {
    const safe = (query: string) => searchModels(CATALOG, query).map((m) => [m.item.id, m.safe]);
    expect(safe("claude-opus-5")).toEqual([["claude-opus-4-5", false]]);
    expect(safe("sonet").every(([, ok]) => ok)).toBe(true);
    expect(safe("gpt4o")).toEqual([["gpt-4o", true]]);
  });
});
