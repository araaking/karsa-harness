import { describe, expect, test } from "bun:test";
import type { Tool } from "../../src/core";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { entriesOfType, makeAgent, ok, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { answering, select } from "./helpers";

function fakeBash(executed: string[]): Tool {
  return toolWith(
    "bash",
    async (_id, params) => {
      executed.push((params as { command: string }).command);
      return ok("done");
    },
    {
      describe: (p) => {
        const command = (p as { command: string }).command;
        return { action: "bash", resource: command, summary: `run ${command}` };
      },
    },
  );
}

function gateFor(over: Partial<Parameters<typeof createGate>[0]> = {}) {
  return createGate({
    cwd: "/work/proj",
    mode: "unattended",
    rules: [],
    allow: [],
    allowAll: false,
    store: createMemoryRuleStore(),
    irreversibleTools: new Set(),
    defaultAllowTools: new Set(),
    knownTools: new Set(["bash"]),
    platform: "linux",
    ...over,
  });
}

function decisions(h: ReturnType<typeof makeAgent>) {
  return entriesOfType(h.sink.entries, "permission/decision").map((e) => (e as { data: Record<string, unknown> }).data);
}

describe("real gate in the real loop", () => {
  test("hard-denied call is not executed; decision logged with source rule; model sees an error", async () => {
    const executed: string[] = [];
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "bash", args: { command: "rm -rf ~" } }]), textReply("ok, will not do that")],
      { tools: [fakeBash(executed)], hooks: { beforeToolCall: gateFor() } },
    );
    const r = await h.agent.prompt("clean up");
    expect(r.stopReason).toBe("end_turn");
    expect(executed).toEqual([]);
    expect(decisions(h)).toEqual([
      expect.objectContaining({ toolCallId: "c1", name: "bash", decision: "deny", source: "rule" }),
    ]);
    const toolMsg = h.agent.messages.find((m) => m.role === "tool");
    expect(toolMsg).toMatchObject({ isError: true });
    expect(JSON.stringify(toolMsg)).toContain("Permission denied");
  });

  test("unattended: a call that needs approval is denied with source unattended; a read-only one runs", async () => {
    const executed: string[] = [];
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "c1", name: "bash", args: { command: "git push" } },
          { id: "c2", name: "bash", args: { command: "git status" } },
        ]),
        textReply("done"),
      ],
      { tools: [fakeBash(executed)], hooks: { beforeToolCall: gateFor() } },
    );
    await h.agent.prompt("go");
    expect(executed).toEqual(["git status"]);
    const d = decisions(h);
    expect(d[0]).toMatchObject({
      toolCallId: "c1",
      decision: "deny",
      source: "unattended",
      reason: "needs approval, and nobody is present to give it",
    });
    expect(d[1]).toMatchObject({ toolCallId: "c2", decision: "allow", source: "rule" });
  });

  test("interactive: the user's answer decides, and is logged with source user", async () => {
    const executed: string[] = [];
    const { ask, requests } = answering((req) => (req.summary.includes("npm publish") ? select("reject_once") : select("allow_once")));
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "c1", name: "bash", args: { command: "npm publish" } },
          { id: "c2", name: "bash", args: { command: "npm test" } },
        ]),
        textReply("done"),
      ],
      { tools: [fakeBash(executed)], hooks: { beforeToolCall: gateFor({ mode: "interactive", ask }) } },
    );
    await h.agent.prompt("go");
    expect(requests).toHaveLength(2);
    expect(executed).toEqual(["npm test"]);
    const d = decisions(h);
    expect(d[0]).toMatchObject({ decision: "deny", source: "user", reason: "the user rejected this call" });
    expect(d[1]).toMatchObject({ decision: "allow", source: "user" });
  });
});
