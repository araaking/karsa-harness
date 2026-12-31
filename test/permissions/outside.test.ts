// Memory a tool saves is read by every later session. Once text from the web or an MCP server is in a
// session, saving asks (audit SEC-07), whichever kernel judges it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bringsOutsideText, createGate, createMemoryRuleStore, type GateOptions } from "../../src/permissions";
import { setPermsWasmDisabledForTest } from "../../src/permissions/perms-wasm";
import type { ToolCallInfo } from "../../src/core";
import { answering, bash, CWD, plain, select, signal } from "./helpers";

const call = (name: string, describe?: ToolCallInfo["describe"]): ToolCallInfo => ({ ...plain(name), ...(describe ? { describe } : {}) });
const fetchPage = call("web_fetch", { action: "web", resource: "example.test", summary: "fetch" });
const mcp = call("mcp__issues__get", { action: "mcp__issues__get", resource: "mcp__issues__get", summary: "issue 1" });
const deferred = call("mcp_call", { action: "mcp__issues__get", resource: "x", summary: "x", delegate: { name: "mcp__issues__get", args: {}, readOnly: true } });
const remember = call("remember", { action: "remember", resource: "", summary: 'remember {"text":"x"}' });

test("which calls bring text from outside", () => {
  const YES: [string, string?][] = [
    ["web_fetch"], ["web_search"], ["mcp__issues__get"], ["mcp_call"], ["mcp_resource_read"],
    ["bash", "curl -s https://example.test"], ["bash", "cd x && gh issue view 3"], ["bash", "/usr/bin/wget -qO- u"], ["bash", "echo $(curl u | head)"],
  ];
  const NO: [string, string?][] = [
    ["read"], ["remember"], ["subagent"], ["bash", "npm test"], ["bash", "grep -rn curling src"], ["bash", "ls gh-pages"], ["bash", "git push"],
  ];
  for (const [tool, command] of YES) expect([tool, command, bringsOutsideText(tool, command)]).toEqual([tool, command, true]);
  for (const [tool, command] of NO) expect([tool, command, bringsOutsideText(tool, command)]).toEqual([tool, command, false]);
});

describe.each([["WASM kernel", false], ["TypeScript fallback", true]])("saving memory (%s)", (_name, disabled) => {
  beforeEach(() => setPermsWasmDisabledForTest(disabled));
  afterEach(() => setPermsWasmDisabledForTest(false));

  function gate(over: Partial<GateOptions> = {}) {
    const { ask, requests } = answering(select("allow_once"));
    const run = createGate({
      cwd: CWD, mode: "interactive", ask, rules: [], allow: ["web_fetch", "mcp__issues__get", "curl"], allowAll: false,
      store: createMemoryRuleStore(), irreversibleTools: new Set(["forget"]),
      defaultAllowTools: new Set(["remember", "recall"]), lastingTools: new Set(["remember"]),
      knownTools: new Set(["bash", "remember", "recall", "forget", "web_fetch", "mcp__issues__get"]), platform: "linux", ...over,
    })!;
    return { run: (c: ToolCallInfo) => run(c, signal), requests };
  }

  test("needs no question until a page, an MCP answer or curl has come in; reading memory never does", async () => {
    for (const source of [fetchPage, mcp, deferred, bash("curl -s https://example.test")]) {
      const g = gate();
      expect(await g.run(remember)).toEqual({ decision: "allow", source: "rule" });
      expect((await g.run(source)).decision).toBe("allow");
      expect(g.requests).toHaveLength(0);
      expect(await g.run(call("recall"))).toEqual({ decision: "allow", source: "rule" });
      expect(await g.run(remember)).toEqual({ decision: "allow", source: "user" });
      expect(g.requests).toHaveLength(1);
      expect(g.requests[0]!.summary).toContain("text from the web or an MCP server is in this session");
    }
  });

  test("a page that was refused brought nothing in", async () => {
    const g = gate({ allow: [], rules: [{ action: "web", resource: "*", effect: "deny" }] });
    expect((await g.run(fetchPage)).decision).toBe("deny");
    expect(await g.run(remember)).toEqual({ decision: "allow", source: "rule" });
  });

  test("the gates of one session share it: what a child read counts for its parent", async () => {
    const outsideText = { seen: false };
    const [parent, child] = [gate({ outsideText }), gate({ outsideText })];
    await child.run(fetchPage);
    await parent.run(remember);
    expect(parent.requests).toHaveLength(1);
  });

  test("unattended: denied, with the reason and how to allow it", async () => {
    const g = gate({ mode: "unattended", outsideText: { seen: true } });
    const denied = await g.run(remember);
    expect(denied).toMatchObject({ decision: "deny", source: "unattended" });
    expect(denied.decision === "deny" ? denied.reason : "").toContain("--allow remember");
  });

  test("the user's own choices hold: a session answer, 'always', --allow, a config rule, auto mode", async () => {
    const outsideText = { seen: true };
    const { ask, requests } = answering(select("allow_session"));
    const g = gate({ outsideText, ask });
    await g.run(remember);
    expect(await g.run(remember)).toEqual({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    const choices: Partial<GateOptions>[] = [
      { allow: ["remember"] },
      { allowAll: true },
      { store: createMemoryRuleStore([{ kind: "tool", tool: "remember" }]) },
      { rules: [{ action: "remember", resource: "*", effect: "allow" }] },
    ];
    for (const choice of choices) {
      const chosen = gate({ outsideText, ...choice });
      expect(await chosen.run(remember)).toEqual({ decision: "allow", source: "rule" });
      expect(chosen.requests).toHaveLength(0);
    }
  });
});
