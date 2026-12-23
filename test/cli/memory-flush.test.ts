// The pre-compaction memory flush and `/memory` (F2-12).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { buildMainAgent } from "../../src/cli/session/session-agent";
import { createSessionHost, type SessionHost } from "../../src/cli/session/session-host";
import { buildReviewKit, type ReviewKitInputs } from "../../src/cli/session/session-review";
import { readSpend } from "../../src/cli/store/spend";
import { parseConfig } from "../../src/config";
import { createMemorySink } from "../../src/core";
import { createNoneProvider, type MemorySession } from "../../src/memory";
import { errorTurn, FakeLlmClient, textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { configToml, fakeMemory, makeHarness, makeSandbox, sessionFolder, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let host: SessionHost | undefined;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  await sb.cleanup();
});

const FLUSH_ON = "[review]\nenabled = true\nmemory_flush = true\nmemory_interval = 0\nskill_interval = 0\non_exit = false\n";
const long = "word ".repeat(200);

/** Three turns of history, then whatever `/compact` needs. */
async function openWithHistory(turns: Turn[], memory = fakeMemory()) {
  await writeTestConfig(sb, {
    memory: memory.provider.name,
    review: FLUSH_ON,
    extra: "[compaction]\nkeep_recent = 2\n",
  });
  const h = makeHarness(sb, { memory, turns: [textReply(long), textReply(long), textReply(long), ...turns] });
  const notices: string[] = [];
  // No background review on this surface (as in `karsa run`): the flush works all the same.
  host = await createSessionHost({
    deps: h.deps,
    loaded: await loadCliConfig(h.deps),
    session: { mode: "interactive", allow: [], allowAll: false },
    transport: { notice: (m) => void notices.push(m) },
    features: { checkpoints: false, review: false, steering: false },
  });
  for (const text of ["first", "second", "third"]) await host.prompt(text);
  return { h, host, memory, notices };
}

const flushPrompts = (llm: FakeLlmClient) =>
  llm.requests.filter((r) => r.tools.some((t) => t.name === "fake_note") && !r.tools.some((t) => t.name === "bash"));

describe("memory flush before compaction", () => {
  test("runs once per compaction, saves through the memory tools, and its cost goes to the ledger", async () => {
    const { h, host, memory, notices } = await openWithHistory([
      textReply("## Goal\nsummary"),
      toolCallTurn([{ id: "f1", name: "fake_note", args: { text: "keep this" } }]),
      textReply("saved"),
    ]);
    const compacted = await host.dispatchLine("/compact");
    expect(compacted).toMatchObject({ kind: "output", output: expect.stringContaining("Conversation compacted") });
    expect(memory.calls.noteArgs).toEqual([{ text: "[src:review] keep this" }]);
    expect(flushPrompts(h.llm)).toHaveLength(2); // one review run: the tool call and its answer
    expect(notices.join("\n")).toContain("[review: fake_note");
    expect(readdirSync(join(sessionFolder(sb), "reviews"))).toEqual(["1.jsonl"]);
    await host.close();
    const ledger = await readSpend(sb.home, 0);
    expect(ledger.filter((e) => e.kind === "review")).toHaveLength(1);
  });

  test("a failing flush does not stop the compaction", async () => {
    const { host, notices } = await openWithHistory([textReply("## Goal\nsummary"), errorTurn("flush model is down")]);
    const before = host.session.agent.messages.length;
    const compacted = await host.dispatchLine("/compact");
    expect(compacted).toMatchObject({ output: expect.stringContaining("Conversation compacted") });
    expect(host.session.agent.messages.length).toBeLessThan(before);
    expect(notices.join("\n")).toContain("review failed");
  });

  test("each step has a time limit, and running out of it does not stop the compaction either", async () => {
    let flushAborted = false;
    let hookAborted = false;
    const hang = (signal: AbortSignal, mark: () => void) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => (mark(), reject(new Error("timed out"))), { once: true });
      });
    const memory: MemorySession = {
      ...(await createNoneProvider().start({ cwd: sb.cwd, sessionId: "s" })),
      flush: (_dropped, signal) => hang(signal, () => (flushAborted = true)),
    };
    const warnings: string[] = [];
    const config = parseConfig(configToml({ extra: "[compaction]\nkeep_recent = 2\nllm = false\n" }), { defaultMemoryProvider: "none" });
    const agent = buildMainAgent({
      llm: new FakeLlmClient([textReply(long), textReply(long), textReply(long)]),
      model: "fake-model",
      system: "s",
      tools: [],
      sessionId: "s",
      sink: createMemorySink(),
      cwd: sb.cwd,
      config,
      contextWindow: undefined,
      mode: "standard",
      explicitMode: false,
      gate: async () => ({ decision: "allow", source: "default" }),
      memory,
      providers: [],
      priceOverrides: {},
      now: () => 0,
      onWarning: (m) => warnings.push(m),
      beforeCompaction: (_dropped, signal) => hang(signal, () => (hookAborted = true)),
      flushTimeoutMs: 20,
    });
    for (const text of ["first", "second", "third"]) await agent.prompt(text);
    expect(await agent.compactNow()).toBe(true);
    expect([flushAborted, hookAborted]).toEqual([true, true]);
    expect(warnings.join("\n")).toContain("memory flush before compaction failed: timed out");
    await agent.close();
  });


  test("the flush and the background reviewer never write the same review log", () => {
    // Both number from the logs that exist when they start; the kit hands out each number once.
    const inputs = { home: sb.home, config: { review: { maxIterations: 1 }, permissions: { rules: [] } }, review: {} };
    const kit = buildReviewKit(inputs as unknown as ReviewKitInputs);
    expect([kit.claimIndex!(1), kit.claimIndex!(1), kit.claimIndex!(2), kit.claimIndex!(7)]).toEqual([1, 2, 3, 7]);
  });
});

describe("/memory", () => {
  test("a provider without the optional methods works, and says what it cannot do", async () => {
    const { host } = await openWithHistory([textReply("## Goal\nsummary"), textReply("nothing to save")]);
    expect(host.session.memory.maintain).toBeUndefined();
    expect(await host.dispatchLine("/memory maintain")).toMatchObject({ output: "The active memory provider does not support upkeep." });
    expect(await host.dispatchLine("/memory proposals")).toMatchObject({ output: "The active memory provider does not support proposals." });
    expect(await host.dispatchLine("/compact")).toMatchObject({ output: expect.stringContaining("Conversation compacted") });
  });

  test("what the memory server returns is cleaned before it is shown", async () => {
    const memory = fakeMemory();
    const start = memory.provider.start.bind(memory.provider);
    memory.provider.start = async (ctx) => ({ ...(await start(ctx)), proposals: async () => "1. fact\u001b]0;pwned\u0007\n2. more" });
    const { host } = await openWithHistory([], memory);
    expect(await host.dispatchLine("/memory proposals")).toEqual({ kind: "output", output: "1. fact\n2. more" });
  });
});
