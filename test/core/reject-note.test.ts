import { describe, expect, test } from "bun:test";
import { replaySession, type PermissionRequest } from "../../src/core";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { entriesOfType, makeAgent, textOfMessage, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const danger = () =>
  toolWith("danger", async () => ({ content: [{ type: "text", text: "ran" }] }), {
    describe: (p) => ({ action: "danger", resource: String((p as { n?: number }).n ?? ""), summary: "danger" }),
  });

function setup(concurrency: "serial" | "all") {
  const requests: PermissionRequest[] = [];
  const gate = createGate({
    cwd: "/work",
    mode: "interactive",
    ask: async (req) => {
      requests.push(req);
      return requests.length === 1
        ? { outcome: "selected", optionId: "reject_once", feedback: "read the docs first" }
        : { outcome: "selected", optionId: "allow_once" };
    },
    rules: [],
    allow: [],
    allowAll: false,
    store: createMemoryRuleStore(),
    irreversibleTools: new Set(),
    defaultAllowTools: new Set(),
    knownTools: new Set(["danger"]),
  });
  const h = makeAgent(
    [
      toolCallTurn([{ id: "c1", name: "danger", args: { n: 1 } }, { id: "c2", name: "danger", args: { n: 2 } }]),
      toolCallTurn([{ id: "c3", name: "danger", args: { n: 3 } }]),
      textReply("done"),
    ],
    {
      tools: [danger()],
      limits: { toolConcurrency: concurrency },
      hooks: { onSessionStart: async () => {}, beforeToolCall: gate, onTurnEnd: async () => {} },
    },
  );
  return { h, requests };
}

describe("reject with a note reaches one batch of calls only (F1-02)", () => {
  for (const concurrency of ["serial", "all"] as const) {
    test(`${concurrency}: both calls of the turn get the note after one question; the next turn asks again`, async () => {
      const { h, requests } = setup(concurrency);
      await h.agent.prompt("go");
      expect(requests).toHaveLength(2);
      const results = h.agent.messages.filter((m) => m.role === "tool").map(textOfMessage);
      // (The loop guard may add its own reminder under the second, identical, error.)
      expect(results.map((r) => r.split("\n")[0])).toEqual([
        "Permission denied: the user rejected this call: read the docs first",
        "Permission denied: the user rejected this call: read the docs first",
        "ran",
      ]);
      // The reason is in the log, so replaying it gives the same history.
      const decisions = entriesOfType(h.sink.entries, "permission/decision").map((e) => (e as unknown as { data: { reason?: string } }).data.reason);
      expect(decisions.slice(0, 2)).toEqual(Array(2).fill("the user rejected this call: read the docs first"));
      const log = h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      const replayed = replaySession(log);
      expect(replayed.ok && replayed.replay.messages).toEqual([...h.agent.messages]);
    });
  }
});
