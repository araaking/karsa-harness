// F2-14: the deferred pair keeps the model's tool list constant and describes calls by the real name.

import { describe, expect, test } from "bun:test";
import { buildDeferredMcpTools } from "../../src/mcp/client";
import type { Tool } from "../../src/core";

const tool = (name: string): Tool => ({
  name,
  description: `[MCP server "s"] ${name}`,
  parameters: { type: "object" },
  describe: () => ({ action: name, resource: name, summary: name }),
  execute: async () => ({ content: [{ type: "text", text: name }] }),
});

describe("deferred MCP tools (F2-14)", () => {
  test("the offered list is the same two tools before and after use", async () => {
    const offered = buildDeferredMcpTools([tool("mcp__s__issue_list"), tool("mcp__s__weather")]);
    const [search, call] = offered;
    const names = () => offered.map((t) => `${t.name} ${t.description}`);
    const before = names();
    const found = await search!.execute("1", { query: "weather" });
    expect((found.content[0] as { text: string }).text).toContain("mcp__s__weather");
    await call!.execute("2", { name: "mcp__s__weather", arguments: {} });
    expect(names()).toEqual(before);
    expect(offered.map((t) => t.name)).toEqual(["tool_search", "mcp_call"]);
    expect(call!.describe!({ name: "mcp__s__weather", arguments: {} }).action).toBe("mcp__s__weather");
  });
});
