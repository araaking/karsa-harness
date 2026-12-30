import { describe, expect, test } from "bun:test";
import { replayEntries, type AgentOptions, type LogEnvelope } from "../../src/core";
import { entriesOfType, makeAgent, ok, textOfMessage, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Tools that record when they run, what was already logged/announced then, and how many overlap. */
function probe(overrides: Partial<AgentOptions>, calls: { id: string; name: string; args: Record<string, unknown> }[], delays: Record<string, number> = {}) {
  const trace: string[] = [];
  const seenAtStart: Record<string, { logged: boolean; announced: boolean }> = {};
  const state = { active: 0, max: 0 };
  let h!: ReturnType<typeof makeAgent>;
  const mk = (name: string, extra: Record<string, unknown> = {}) =>
    toolWith(
      name,
      async (id) => {
        seenAtStart[id] = {
          logged: entriesOfType(h.sink.entries, "tool/call").some((e) => (e as LogEnvelope & { data: { toolCallId: string } }).data.toolCallId === id),
          announced: h.events.some((e) => e.type === "tool_execution_start" && e.toolCallId === id),
        };
        trace.push(`run ${id}`);
        state.active++;
        state.max = Math.max(state.max, state.active);
        await sleep(delays[id] ?? 5);
        state.active--;
        trace.push(`done ${id}`);
        return ok(`result ${id}`);
      },
      extra,
    );
  const tools = [mk("read", { readOnly: true }), mk("write"), mk("ask_user", { readOnly: true }), mk("todo", { readOnly: true })];
  h = makeAgent([toolCallTurn(calls), textReply("done")], { tools, ...overrides });
  return { h, trace, seenAtStart, state };
}

const resultIds = (h: ReturnType<typeof makeAgent>) =>
  entriesOfType(h.sink.entries, "tool/result").map((e) => (e as LogEnvelope & { data: { toolCallId: string } }).data.toolCallId);
const endIds = (h: ReturnType<typeof makeAgent>) =>
  h.events.flatMap((e) => (e.type === "tool_execution_end" ? [e.toolCallId] : []));

const reads = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, name: "read", args: { path: `/f${i}` } }));

describe("parallel tool calls are announced before they run (#25)", () => {
  for (const [label, limits] of [
    ["parallel_tools", { parallelTools: true }],
    ["tool_concurrency safe", { toolConcurrency: "safe" as const }],
    ["the default", {}],
    ["tool_concurrency serial", { toolConcurrency: "serial" as const }],
  ] as const) {
    test(`${label}: tool/call is logged and tool_execution_start emitted before the call executes`, async () => {
      const { h, seenAtStart } = probe({ limits }, reads(3));
      await h.agent.prompt("go");
      expect(Object.keys(seenAtStart)).toHaveLength(3);
      for (const seen of Object.values(seenAtStart)) expect(seen).toEqual({ logged: true, announced: true });
    });
  }

  test("end events come in completion order, logged results and history in call order, replay is exact", async () => {
    const { h } = probe({ limits: { parallelTools: true } }, reads(3), { r0: 40, r1: 20, r2: 1 });
    await h.agent.prompt("go");
    expect(endIds(h)).toEqual(["r2", "r1", "r0"]);
    expect(resultIds(h)).toEqual(["r0", "r1", "r2"]);
    const tools = h.agent.messages.filter((m) => m.role === "tool");
    expect(tools.map(textOfMessage)).toEqual(["result r0", "result r1", "result r2"]);
    const replay = replayEntries({ type: "session", version: 1, id: "s", cwd: "/w", model: "m", createdAt: 0 }, h.sink.entries as LogEnvelope[]);
    expect(replay.messages).toEqual([...h.agent.messages]);
  });

  test("a finished result is logged as soon as every earlier call is done, not only at the end of the turn", async () => {
    let loggedWhileSlowRan: string[] = [];
    let h!: ReturnType<typeof makeAgent>;
    const slow = toolWith("slow", async () => {
      await sleep(40);
      loggedWhileSlowRan = resultIds(h);
      return ok("s");
    });
    const fast = toolWith("fast", async () => ok("f"));
    h = makeAgent(
      [toolCallTurn([{ id: "a", name: "fast", args: {} }, { id: "b", name: "slow", args: {} }]), textReply("done")],
      { tools: [slow, fast], limits: { parallelTools: true } },
    );
    await h.agent.prompt("go");
    expect(loggedWhileSlowRan).toEqual(["a"]);
  });

  test("an abort in the middle of a batch still gives every call one logged result, in call order", async () => {
    const { h } = probe({ limits: { parallelTools: true, maxParallel: 2 } }, reads(4), { r0: 200, r1: 200, r2: 200, r3: 200 });
    const p = h.agent.prompt("go");
    setTimeout(() => h.agent.abort(), 30);
    expect((await p).stopReason).toBe("cancelled");
    expect(resultIds(h)).toEqual(["r0", "r1", "r2", "r3"]);
    expect(endIds(h).sort()).toEqual(["r0", "r1", "r2", "r3"]);
    expect(h.agent.messages.filter((m) => m.role === "tool")).toHaveLength(4);
  });
});

describe("barrier scheduling (F1-03)", () => {
  test("safe: two reads overlap, the write starts after both, the last read after the write", async () => {
    const calls = [
      { id: "a", name: "read", args: { path: "/a" } },
      { id: "b", name: "read", args: { path: "/b" } },
      { id: "w", name: "write", args: { path: "/c" } },
      { id: "d", name: "read", args: { path: "/c" } },
    ];
    const { h, trace, state } = probe({ limits: { toolConcurrency: "safe" } }, calls, { a: 20, b: 20 });
    await h.agent.prompt("go");
    expect(state.max).toBe(2);
    expect(trace.slice(0, 2)).toEqual(["run a", "run b"]);
    expect(trace.indexOf("run w")).toBeGreaterThan(Math.max(trace.indexOf("done a"), trace.indexOf("done b")));
    expect(trace.indexOf("run d")).toBeGreaterThan(trace.indexOf("done w"));
  });

  test("ask_user and todo never overlap anything, even though they are read-only", async () => {
    const calls = [
      { id: "a", name: "read", args: {} },
      { id: "q", name: "ask_user", args: {} },
      { id: "t", name: "todo", args: {} },
      { id: "b", name: "read", args: {} },
    ];
    const { h, state } = probe({ limits: { toolConcurrency: "safe" } }, calls);
    await h.agent.prompt("go");
    expect(state.max).toBe(1);
  });

  test("max_parallel caps how many run at once", async () => {
    for (const toolConcurrency of ["safe", "all"] as const) {
      const { h, state } = probe({ limits: { toolConcurrency, maxParallel: 2 } }, reads(5));
      await h.agent.prompt("go");
      expect(state.max).toBe(2);
    }
  });

  test("safe is the default: read-only calls run together, any other call runs alone and in its place", async () => {
    const write = { id: "w", name: "write", args: { path: "/w" } };
    const [r0, r1, r2] = reads(3);
    const { h, state, trace } = probe({}, [r0!, r1!, write, r2!], { r0: 20, r1: 20 });
    await h.agent.prompt("go");
    expect(state.max).toBe(2);
    expect(trace.slice(0, 2)).toEqual(["run r0", "run r1"]);
    expect(trace.slice(4)).toEqual(["run w", "done w", "run r2", "done r2"]);
  });

  test("tool_concurrency = serial: one at a time, in call order", async () => {
    const { h, state, trace } = probe({ limits: { toolConcurrency: "serial" } }, reads(3));
    await h.agent.prompt("go");
    expect(state.max).toBe(1);
    expect(trace).toEqual(["run r0", "done r0", "run r1", "done r1", "run r2", "done r2"]);
  });

  test("tool_concurrency = serial wins over parallel_tools = true", async () => {
    const { h, state } = probe({ limits: { parallelTools: true, toolConcurrency: "serial" } }, reads(3));
    await h.agent.prompt("go");
    expect(state.max).toBe(1);
  });
});
