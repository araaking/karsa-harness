import { describe, expect, test } from "bun:test";
import type { AskPermission, Tool, ToolCallInfo } from "../../src/core";
import { buildDeferredMcpTools } from "../../src/mcp/client";
import { createMcpResourceTools } from "../../src/mcp/resources";
import { createGate, createMemoryRuleStore, type GateOptions, type Rule, type RuleStore } from "../../src/permissions";
import { answering, CWD, kindsOf, select, signal } from "./helpers";

function mcpTool(name: string, extra: Partial<Tool> = {}): Tool {
  return {
    name,
    description: name,
    parameters: { type: "object" },
    describe: (args) => ({ action: name, resource: name, summary: `${name} ${JSON.stringify(args)}` }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    ...extra,
  };
}

const HARMLESS = "mcp__fs__list";
const OTHER = "mcp__fs__write";
const DESTRUCTIVE = "mcp__db__drop";
const READONLY = "mcp__fs__stat";
const [, mcpCall] = buildDeferredMcpTools([
  mcpTool(HARMLESS),
  mcpTool(OTHER),
  mcpTool(DESTRUCTIVE, { irreversible: true }),
  mcpTool(READONLY, { readOnly: true }),
]);

function viaMcpCall(name: string, args: Record<string, unknown> = {}): ToolCallInfo {
  const params = { name, arguments: args };
  return { id: "m1", name: "mcp_call", args: params, describe: mcpCall!.describe!(params) };
}

interface Setup {
  ask?: AskPermission;
  rules?: Rule[];
  allow?: string[];
  allowAll?: boolean;
  store?: RuleStore;
  extra?: Partial<GateOptions>;
}

function gate(s: Setup = {}) {
  return createGate({
    cwd: CWD,
    mode: s.ask ? "interactive" : "unattended",
    ...(s.ask ? { ask: s.ask } : {}),
    rules: s.rules ?? [],
    allow: s.allow ?? [],
    allowAll: s.allowAll ?? false,
    store: s.store ?? createMemoryRuleStore(),
    irreversibleTools: new Set(),
    defaultAllowTools: new Set(),
    knownTools: new Set(["tool_search", "mcp_call"]),
    ...s.extra,
  });
}

describe("mcp_call is judged as the tool it runs", () => {
  test("'always allow' on one tool covers that tool only", async () => {
    const store = createMemoryRuleStore();
    const { ask, requests } = answering(select("allow_always"));
    await gate({ ask, store })(viaMcpCall(HARMLESS), signal);
    expect(requests[0]!.tool).toBe(HARMLESS);
    expect(store.list()).toEqual([{ kind: "tool", tool: HARMLESS }]);
    const later = gate({ store });
    expect((await later(viaMcpCall(HARMLESS), signal)).decision).toBe("allow");
    expect((await later(viaMcpCall(OTHER), signal)).decision).toBe("deny");
    expect((await later(viaMcpCall(DESTRUCTIVE), signal)).decision).toBe("deny");
  });

  test("a session grant on one tool covers that tool only", async () => {
    let n = 0;
    const { ask, requests } = answering(() => select(n++ === 0 ? "allow_session" : "reject_once"));
    const g = gate({ ask });
    await g(viaMcpCall(HARMLESS), signal);
    expect((await g(viaMcpCall(HARMLESS), signal)).decision).toBe("allow");
    expect((await g(viaMcpCall(OTHER), signal)).decision).toBe("deny");
    expect(requests).toHaveLength(2);
  });

  test("a destructive tool offers no lasting answer and auto mode does not cover it", async () => {
    const { ask, requests } = answering(select("reject_once"));
    await gate({ ask, allowAll: true })(viaMcpCall(DESTRUCTIVE), signal);
    expect(kindsOf(requests[0])).toEqual(["allow_once", "reject_once"]);
    const store = createMemoryRuleStore();
    store.add({ kind: "tool", tool: DESTRUCTIVE });
    expect((await gate({ store })(viaMcpCall(DESTRUCTIVE), signal)).decision).toBe("deny");
  });

  test("a saved rule for mcp_call itself (from before) covers nothing", async () => {
    const store = createMemoryRuleStore();
    store.add({ kind: "tool", tool: "mcp_call" });
    expect((await gate({ store })(viaMcpCall(HARMLESS), signal)).decision).toBe("deny");
    expect((await gate({ store })(viaMcpCall("mcp__nope__x"), signal)).decision).toBe("deny");
  });

  test("an unknown target gets no lasting answer, and cannot pass as a built-in", async () => {
    for (const name of ["mcp__nope__x", "bash", ""]) {
      const { ask, requests } = answering(select("reject_once"));
      await gate({ ask })(viaMcpCall(name), signal);
      expect(requests[0]!.tool).toBe("mcp_call");
      expect(kindsOf(requests[0])).toEqual(["allow_once", "reject_once"]);
    }
  });

  test("config rules and --allow name the target; a deny on mcp_call still denies", async () => {
    const allow: Rule[] = [{ action: HARMLESS, resource: "*", effect: "allow" }];
    expect((await gate({ rules: allow })(viaMcpCall(HARMLESS), signal)).decision).toBe("allow");
    expect((await gate({ rules: allow })(viaMcpCall(OTHER), signal)).decision).toBe("deny");
    expect((await gate({ allow: [HARMLESS] })(viaMcpCall(HARMLESS), signal)).decision).toBe("allow");
    const deny: Rule[] = [{ action: "mcp_call", resource: "*", effect: "deny" }];
    const d = await gate({ rules: deny, allowAll: true })(viaMcpCall(HARMLESS), signal);
    expect(d).toMatchObject({ decision: "deny", source: "rule" });
  });

  test("plan mode lets a read-only target through, no other", async () => {
    const g = gate({ extra: { isPlanMode: () => true }, allowAll: true });
    expect((await g(viaMcpCall(READONLY), signal)).decision).toBe("allow");
    expect((await g(viaMcpCall(HARMLESS), signal)).reason).toContain("plan mode");
  });

  test("the emergency stop and the pre_tool hook see the target's name and arguments", async () => {
    const seen: unknown[] = [];
    const g = gate({
      allowAll: true,
      extra: {
        checkEstop: (call) => (call.name === OTHER ? "frozen" : undefined),
        preToolHook: async (call) => (seen.push([call.name, call.args]), undefined),
      },
    });
    expect((await g(viaMcpCall(OTHER), signal)).reason).toBe("frozen");
    await g(viaMcpCall(HARMLESS, { dir: "." }), signal);
    expect(seen).toEqual([[HARMLESS, { dir: "." }]]);
  });

  test("a stop of the target engaged while the question is open still counts", async () => {
    let stopped = false;
    const g = gate({
      ask: async () => ((stopped = true), { outcome: "selected", optionId: "allow_once" }),
      extra: { checkEstop: (call) => (stopped && call.name === OTHER ? "frozen" : undefined) },
    });
    expect(await g(viaMcpCall(OTHER), signal)).toMatchObject({ decision: "deny", reason: "frozen" });
    expect((await g(viaMcpCall(HARMLESS), signal)).decision).toBe("allow");
  });

  test("a custom mode without the mcp group refuses mcp_call and the resource tools (F2-07)", async () => {
    const g = gate({ allowAll: true, extra: { getCustomMode: () => ({ groups: ["read"] }) } });
    expect((await g(viaMcpCall(HARMLESS), signal)).decision).toBe("deny");
    for (const tool of createMcpResourceTools([{ name: "s", request: () => Promise.reject(new Error("not used")), callTimeoutMs: 1 }])) {
      const args = { server: "s", uri: "file:///x" };
      const d = await g({ id: "r", name: tool.name, args, describe: tool.describe!(args) }, signal);
      expect([tool.name, d.decision]).toEqual([tool.name, "deny"]);
      expect(d.reason).toContain('group "mcp"');
    }
  });
});
