// P1-6: pruneForRequest is pure, deterministic, monotonic by chunk, and never touches the history.
import { describe, expect, test } from "bun:test";
import { DEFAULT_PRUNE_SETTINGS, pruneForRequest, replaySession, type PruneSettings } from "../../src/core";
import type { Message } from "../../src/llm/types";
import { makeAgent, textTool } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const S: PruneSettings = { ...DEFAULT_PRUNE_SETTINGS, chunkTokens: 1000, softTrimChars: 4000 };

function turn(i: number, resultChars: number, tool = "read"): Message[] {
  return [
    { role: "assistant", content: [{ type: "tool_call", id: `c${i}`, name: tool, args: { path: `/f${i}` } }] },
    { role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: `R${i}:` + "x".repeat(resultChars) }] },
  ];
}
function history(n: number, resultChars: number): Message[] {
  const out: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
  for (let i = 0; i < n; i++) out.push(...turn(i, resultChars));
  out.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
  return out;
}
const textOf = (m: Message): string => m.content.map((c) => (c.type === "text" ? c.text : "")).join("");

describe("pruneForRequest", () => {
  test("deterministic, does not mutate its input, same objects when nothing is pruned", () => {
    const h = history(8, 6000);
    const snapshot = structuredClone(h);
    const a = pruneForRequest(h, S, { contextWindow: 1_000_000 });
    const b = pruneForRequest(h, S, { contextWindow: 1_000_000 });
    expect(a).toEqual(b);
    expect(h).toEqual(snapshot);
    const small = history(2, 100);
    expect(pruneForRequest(small, S, {}).every((m, i) => m === small[i])).toBe(true);
  });

  test("the last 3 assistant turns are never pruned; older results over 4000 chars become head+tail", () => {
    const h = history(10, 9000);
    const out = pruneForRequest(h, S, { contextWindow: 10_000_000 });
    expect(out).toHaveLength(h.length);
    const assistantIdx = h.map((m, i) => (m.role === "assistant" ? i : -1)).filter((i) => i >= 0);
    const protectedFrom = assistantIdx[assistantIdx.length - 3]!;
    for (let i = protectedFrom; i < h.length; i++) expect(out[i]).toBe(h[i]!); // untouched
    const trimmed = out.filter((m, i) => m.role === "tool" && textOf(m).includes("trimmed") && i < protectedFrom);
    expect(trimmed.length).toBeGreaterThan(0);
    for (const m of trimmed) {
      expect(textOf(m).length).toBeLessThan(4200);
      expect(textOf(m).startsWith("R")).toBe(true); // head kept
    }
    // pairing intact: same roles and call ids in the same order
    expect(out.map((m) => (m.role === "tool" ? m.toolCallId : m.role))).toEqual(h.map((m) => (m.role === "tool" ? m.toolCallId : m.role)));
  });

  test("context >= 50% of the window: old results become stubs naming tool, bytes and the spill path", () => {
    const h = history(10, 9000);
    const out = pruneForRequest(h, { ...S, spillPath: (id) => `/sess/outputs/${id}.txt` }, { contextWindow: 40_000 });
    const stubs = out.filter((m) => m.role === "tool" && textOf(m).startsWith("[tool result cleared:"));
    expect(stubs.length).toBeGreaterThan(0);
    expect(textOf(stubs[0]!)).toMatch(/^\[tool result cleared: read 9\d{3} bytes; full output: \/sess\/outputs\/c\d+\.txt\]$/);
    // below the fraction: no stubs
    const calm = pruneForRequest(h, S, { contextWindow: 10_000_000 });
    expect(calm.some((m) => textOf(m).startsWith("[tool result cleared:"))).toBe(false);
    // without a spill path the stub just omits it
    const noSpill = pruneForRequest(h, S, { contextWindow: 40_000 });
    expect(textOf(noSpill.find((m) => m.role === "tool" && textOf(m).startsWith("[tool result cleared:"))!)).toMatch(/bytes\]$/);
  });

  test("disabled: untouched", () => {
    const h = history(10, 9000);
    expect(pruneForRequest(h, { ...S, enabled: false }, { contextWindow: 40_000 })).toEqual(h);
  });

  test("monotonic by chunk: as the history grows the pruned prefix changes only when a chunk boundary moves", () => {
    // Every pair of consecutive requests: the earlier output is a prefix of the later one, except at chunk steps.
    let changes = 0;
    let prev: Message[] | undefined;
    const steps = 30;
    for (let n = 6; n < 6 + steps; n++) {
      const out = pruneForRequest(history(n, 5000), S, { contextWindow: 10_000_000 });
      if (prev) {
        // everything the previous request sent (but its closing "done" message) must be a prefix of this one
        const stable = prev.length - 1;
        const same = prev.slice(0, stable).every((m, i) => JSON.stringify(m) === JSON.stringify(out[i]));
        if (!same) changes++;
      }
      prev = out;
    }
    // with a 8000-token chunk the boundary moves far less often:
    let bigChunkChanges = 0;
    prev = undefined;
    for (let n = 6; n < 6 + steps; n++) {
      const out = pruneForRequest(history(n, 5000), { ...S, chunkTokens: 8000 }, { contextWindow: 10_000_000 });
      if (prev) {
        const stable = prev.length - 1;
        const same = prev.slice(0, stable).every((m, i) => JSON.stringify(m) === JSON.stringify(out[i]));
        if (!same) bigChunkChanges++;
      }
      prev = out;
    }
    expect(bigChunkChanges).toBeLessThan(changes);
    expect(bigChunkChanges).toBeLessThanOrEqual(Math.ceil((steps * 1300) / 8000) + 1);
  });

  test("adding one small message never moves the boundary", () => {
    const h = history(10, 9000);
    const a = pruneForRequest(h, S, { contextWindow: 10_000_000 });
    const h2 = [...h, { role: "user", content: [{ type: "text", text: "ok" }] } as Message];
    const b = pruneForRequest(h2, S, { contextWindow: 10_000_000 });
    expect(b.slice(0, a.length)).toEqual(a);
  });
});

describe("pruning in the loop: wire copy only", () => {
  test("the model sees trimmed old output; history, log and replay keep the full output", async () => {
    const big = "z".repeat(9000);
    const turns = [
      ...Array.from({ length: 8 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "big", args: { n: i } }])),
      textReply("done"),
    ];
    const h = makeAgent(turns, {
      tools: [textTool("big", (a) => `${JSON.stringify(a)}${big}`)],
      limits: { maxTurns: 50, prune: { chunkTokens: 1000 } },
    });
    await h.agent.prompt("go");
    const lastReq = h.llm.requests.at(-1)!.messages;
    const wire = lastReq.filter((m) => m.role === "tool").map(textOf);
    expect(wire.some((t) => t.includes("trimmed to fit"))).toBe(true);
    // the live history has every result in full
    const stored = h.agent.messages.filter((m) => m.role === "tool").map(textOf);
    expect(stored.every((t) => t.length > 9000)).toBe(true);
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });

  test("prune disabled: the wire carries everything", async () => {
    const turns = [
      ...Array.from({ length: 8 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "big", args: { n: i } }])),
      textReply("done"),
    ];
    const h = makeAgent(turns, {
      tools: [textTool("big", (a) => `${JSON.stringify(a)}${"z".repeat(9000)}`)],
      limits: { maxTurns: 50, prune: { enabled: false } },
    });
    await h.agent.prompt("go");
    expect(h.llm.requests.at(-1)!.messages.filter((m) => m.role === "tool").every((m) => textOf(m).length > 9000)).toBe(true);
  });

  test("hard-cleared stub includes tool/result outputPath (live and after resume)", async () => {
    const big = "y".repeat(9000);
    const turns = [
      ...Array.from({ length: 8 }, (_, i) => toolCallTurn([{ id: `s${i}`, name: "spilled", args: { n: i } }])),
      textReply("done"),
    ];
    const spillTool = {
      name: "spilled",
      description: "spilled",
      parameters: { type: "object", properties: { n: { type: "integer" } } },
      execute: async (id: string) => ({
        content: [{ type: "text" as const, text: big }],
        details: { outputPath: `/tmp/outputs/${id}.txt` },
      }),
    };
    const h = makeAgent(turns, {
      tools: [spillTool],
      limits: { maxTurns: 50, contextWindow: 10_000, compaction: { enabled: false }, prune: { chunkTokens: 1000, hardClearFraction: 0.2 } },
    });
    await h.agent.prompt("go");
    const lastWire = h.llm.requests.at(-1)!.messages.filter((m) => m.role === "tool").map(textOf);
    expect(lastWire.some((t) => t.includes("full output: /tmp/outputs/s0.txt"))).toBe(true);

    // Resumed session seeds outputPaths from replay and preserves spill paths in cleared stubs.
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    const resumed = makeAgent([textReply("ok")], {
      tools: [spillTool],
      limits: { maxTurns: 50, contextWindow: 10_000, compaction: { enabled: false }, prune: { chunkTokens: 1000, hardClearFraction: 0.2 } },
      resume: {
        messages: parsed.replay.messages,
        lastSeq: parsed.replay.lastSeq,
        headerWritten: true,
        ...(parsed.replay.outputPaths ? { outputPaths: parsed.replay.outputPaths } : {}),
      },
    });
    await resumed.agent.prompt("follow up");
    const resumedWire = resumed.llm.requests[0]!.messages.filter((m) => m.role === "tool").map(textOf);
    expect(resumedWire.some((t) => t.includes("full output: /tmp/outputs/s0.txt"))).toBe(true);
  });
});
