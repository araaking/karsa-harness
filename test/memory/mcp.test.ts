import { describe, expect, test } from "bun:test";
import { connectMcp, type McpConnection } from "../../src/memory/ingatan/mcp";
import { createIngatanProvider } from "../../src/memory/ingatan/provider";

describe("connectMcp failures explain themselves", () => {
  test("includes the server stderr tail when the server dies during start", async () => {
    // Not ingatan: a throwaway process that writes a config-style error and exits.
    await expect(
      connectMcp({
        command: process.execPath,
        args: ["-e", "console.error('business is not set in config'); process.exit(1)"],
        cwd: process.cwd(),
        startTimeoutMs: 15_000,
      }),
    ).rejects.toThrow(/business is not set in config/);
  }, 30_000);
});

describe("P1-7 memory engine: auto-recall, skip_served, directives, flush, annotations, reconnect", () => {
  const okRunner = async () => ({ code: 0, stdout: "", stderr: "" });

  test("two prompts call recall twice; second call passes served IDs in skip_served; brief is emitted once", async () => {
    const recallCalls: Record<string, unknown>[] = [];
    const rememberCalls: Record<string, unknown>[] = [];
    const conn: McpConnection = {
      tools: [
        { name: "brief", description: "brief", inputSchema: { type: "object", properties: {} } },
        {
          name: "recall",
          description: "recall",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" }, skip_served: { type: "array", items: { type: "string" } } },
          },
        },
        { name: "remember", description: "remember", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      ],
      async callTool(name, args) {
        if (name === "brief") return { texts: ["# Ingatan brief: code / karsa\n- [f_aaaaaaaa1111] brief fact"], isError: false };
        if (name === "recall") {
          recallCalls.push(args);
          return recallCalls.length === 1
            ? { texts: ["[f_bbbbbbbb2222] first recall"], isError: false }
            : { texts: ["[f_cccccccc3333] second recall"], isError: false };
        }
        if (name === "remember") {
          rememberCalls.push(args);
          return { texts: ["Saved"], isError: false };
        }
        return { texts: [], isError: false };
      },
      async close() {},
    };
    const provider = createIngatanProvider(
      { auto_recall: true, recall_budget_tokens: 1200, directive_capture: true },
      { runner: okRunner, connect: async () => conn },
    );
    const session = await provider.start({ cwd: process.cwd(), sessionId: "s1" });
    expect(session.contextProvider?.scope).toBe("prompt");

    const first = await session.contextProvider!.blocks("remember: always use bun");
    expect(first).toHaveLength(2);
    expect(first[0]).toContain("f_aaaaaaaa1111");
    expect(first[1]).toContain("<ingatan-recall>");
    expect(first[1]).toContain("f_bbbbbbbb2222");
    expect(recallCalls[0]!.skip_served).toEqual(["f_aaaaaaaa1111"]);
    expect(rememberCalls).toEqual([{ text: "always use bun" }]);

    const second = await session.contextProvider!.blocks("next question");
    expect(second).toHaveLength(1);
    expect(second[0]).toContain("f_cccccccc3333");
    expect(recallCalls[1]!.skip_served).toEqual(["f_aaaaaaaa1111", "f_bbbbbbbb2222"]);

    // Flush extracts directives from dropped user messages not yet remembered.
    await session.flush!(
      [{ role: "user", content: [{ type: "text", text: "ingat ya: deploy staging dulu\nremember: always use bun" }] }],
      new AbortController().signal,
    );
    expect(rememberCalls).toEqual([{ text: "always use bun" }, { text: "deploy staging dulu" }]);
    await session.stop();
  });

  test("server annotations override hardcoded readOnly/irreversible flags", async () => {
    const conn: McpConnection = {
      tools: [
        { name: "brief", description: "brief", inputSchema: { type: "object", properties: {} } },
        { name: "recall", description: "recall", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },
        { name: "custom_read", description: "r", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
        { name: "custom_nuke", description: "d", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: true } },
        { name: "forget", description: "f", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: false } },
      ],
      async callTool(name) {
        return name === "brief" ? { texts: ["# Ingatan brief: a / b"], isError: false } : { texts: ["ok"], isError: false };
      },
      async close() {},
    };
    const provider = createIngatanProvider({ auto_recall: false }, { runner: okRunner, connect: async () => conn });
    const session = await provider.start({ cwd: process.cwd(), sessionId: "s2" });
    const byName = new Map(session.tools.map((t) => [t.name, t]));
    expect(byName.get("ingatan_recall")?.readOnly).toBeUndefined();
    expect(byName.get("ingatan_custom_read")?.readOnly).toBe(true);
    expect(byName.get("ingatan_custom_nuke")?.irreversible).toBe(true);
    expect(byName.get("ingatan_forget")?.irreversible).toBeUndefined();
    await session.stop();
  });

  test("reconnects once on disconnect and retries; second disconnect surfaces error", async () => {
    let connects = 0;
    let recalls = 0;
    const warnings: string[] = [];
    const makeConn = (id: number): McpConnection => ({
      tools: [
        { name: "brief", description: "brief", inputSchema: { type: "object", properties: {} } },
        { name: "recall", description: "recall", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
      ],
      async callTool(name) {
        if (name === "brief") return { texts: ["# Ingatan brief: a / b"], isError: false };
        recalls++;
        if (id === 1) throw new Error("connection closed");
        if (recalls === 2) return { texts: ["recovered"], isError: false };
        throw new Error("EPIPE broken pipe");
      },
      async close() {},
    });
    const provider = createIngatanProvider(
      { auto_recall: false },
      {
        runner: okRunner,
        connect: async () => makeConn(++connects),
        onWarning: (m) => warnings.push(m),
      },
    );
    const session = await provider.start({ cwd: process.cwd(), sessionId: "s3" });
    const recallTool = session.tools.find((t) => t.name === "ingatan_recall")!;
    const okRes = await recallTool.execute("1", { query: "q" });
    expect(okRes.isError).toBeUndefined();
    expect(okRes.content[0]).toEqual({ type: "text", text: "recovered" });
    expect(connects).toBe(2);
    expect(warnings.some((w) => w.includes("reconnecting"))).toBe(true);

    // Second failure after reconnect returns an error result cleanly.
    const failConn: McpConnection = {
      tools: [{ name: "recall", description: "r", inputSchema: { type: "object", properties: {} } }],
      async callTool() {
        throw new Error("connection closed again");
      },
      async close() {},
    };
    const p2 = createIngatanProvider(
      { auto_recall: false },
      {
        runner: okRunner,
        connect: async () => {
          connects++;
          return connects === 3 ? makeConn(99) : failConn;
        },
      },
    );
    const s2 = await p2.start({ cwd: process.cwd(), sessionId: "s4" });
    const failRes = await s2.tools.find((t) => t.name === "ingatan_recall")!.execute("2", { query: "q" });
    expect(failRes.isError).toBe(true);
    expect(failRes.content[0]?.type === "text" && failRes.content[0].text).toContain("Memory call failed");
    await session.stop();
    await s2.stop();
  });
});
