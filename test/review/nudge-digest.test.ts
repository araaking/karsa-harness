import { describe, expect, test } from "bun:test";
import { buildReviewPrompt, digestHistory, Nudges, NOTHING_TO_SAVE, type NudgeOptions } from "../../src/review";
import { OMITTED_RESULT } from "../../src/review/digest";
import type { Message } from "../../src/llm/types";
import { asstCall, asstMsg, toolMsg, userMsg } from "./helpers";

const opts = (o: Partial<NudgeOptions> = {}): NudgeOptions => ({
  memoryInterval: 3,
  skillInterval: 5,
  memoryPossible: true,
  skillPossible: true,
  ...o,
});

describe("Nudges", () => {
  test("memory counts one per prompt; skill counts tool iterations", () => {
    const n = new Nudges(opts());
    n.promptEnded({ stopReason: "end_turn", toolIterations: 2 });
    n.promptEnded({ stopReason: "end_turn", toolIterations: 0 });
    expect(n.counts).toEqual({ memory: 2, skill: 2 });
    expect(n.dueKind()).toBeUndefined();
  });

  test("only end_turn prompts count", () => {
    const n = new Nudges(opts());
    for (const stopReason of ["cancelled", "error", "max_tokens", "max_turn_requests", "refusal"] as const) {
      n.promptEnded({ stopReason, toolIterations: 9 });
    }
    expect(n.counts).toEqual({ memory: 0, skill: 0 });
  });

  test("a kind is due at its interval; both due give combined", () => {
    const n = new Nudges(opts());
    for (let i = 0; i < 3; i++) n.promptEnded({ stopReason: "end_turn", toolIterations: 0 });
    expect(n.dueKind()).toBe("memory");
    n.promptEnded({ stopReason: "end_turn", toolIterations: 6 });
    expect(n.dueKind()).toBe("combined");
    const s = new Nudges(opts());
    s.promptEnded({ stopReason: "end_turn", toolIterations: 5 });
    expect(s.dueKind()).toBe("skill");
  });

  test("consume resets only the counters that triggered", () => {
    const n = new Nudges(opts());
    for (let i = 0; i < 3; i++) n.promptEnded({ stopReason: "end_turn", toolIterations: 1 });
    expect(n.counts).toEqual({ memory: 3, skill: 3 });
    n.consume("memory");
    expect(n.counts).toEqual({ memory: 0, skill: 3 });
    n.consume("combined");
    expect(n.counts).toEqual({ memory: 0, skill: 0 });
    n.promptEnded({ stopReason: "end_turn", toolIterations: 4 });
    n.consume("skill");
    expect(n.counts).toEqual({ memory: 1, skill: 0 });
  });

  test("interval 0 turns a kind off; an impossible kind is never due; none possible = not available", () => {
    const n = new Nudges(opts({ memoryInterval: 0 }));
    for (let i = 0; i < 20; i++) n.promptEnded({ stopReason: "end_turn", toolIterations: 0 });
    expect(n.due().memory).toBe(false);
    expect(n.memoryOn).toBe(false);
    expect(n.available).toBe(true);

    const noMemory = new Nudges(opts({ memoryPossible: false }));
    for (let i = 0; i < 20; i++) noMemory.promptEnded({ stopReason: "end_turn", toolIterations: 0 });
    expect(noMemory.dueKind()).toBeUndefined();
    noMemory.promptEnded({ stopReason: "end_turn", toolIterations: 9 });
    expect(noMemory.dueKind()).toBe("skill");

    expect(new Nudges(opts({ memoryPossible: false, skillPossible: false })).available).toBe(false);
    expect(new Nudges(opts({ memoryInterval: 0, skillInterval: 0 })).available).toBe(false);
  });

  test("noteSaved resets one counter", () => {
    const n = new Nudges({ memoryInterval: 1, skillInterval: 1, memoryPossible: true, skillPossible: true });
    n.promptEnded({ stopReason: "end_turn", toolIterations: 1 });
    n.noteSaved("memory");
    expect(n.due()).toEqual({ memory: false, skill: true });
    n.noteSaved("skill");
    expect(n.due()).toEqual({ memory: false, skill: false });
  });

  test("anyKind: every kind that is on", () => {
    expect(new Nudges(opts()).anyKind()).toBe("combined");
    expect(new Nudges(opts({ skillPossible: false })).anyKind()).toBe("memory");
    expect(new Nudges(opts({ memoryInterval: 0 })).anyKind()).toBe("skill");
    expect(new Nudges(opts({ memoryInterval: 0, skillInterval: 0 })).anyKind()).toBeUndefined();
  });
});

describe("digestHistory", () => {
  /** user, assistant-with-call, tool, assistant, per prompt. */
  function conversation(prompts: number): Message[] {
    const out: Message[] = [];
    for (let i = 0; i < prompts; i++) out.push(userMsg(`u${i}`), asstCall(`c${i}`), toolMsg(`c${i}`), asstMsg(`a${i}`));
    return out;
  }
  const textOf = (m: Message) => m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const size = (ms: Message[]) => JSON.stringify(ms).length;
  function expectValid(d: Message[]): void {
    expect(d[0]!.role).toBe("user");
    for (let i = 1; i < d.length; i++) expect(d[i]!.role === "user" && d[i - 1]!.role === "user").toBe(false);
    const ids = new Set<string>();
    for (const x of d) {
      if (x.role === "assistant") x.content.forEach((c) => c.type === "tool_call" && ids.add(c.id));
      if (x.role === "tool") expect(ids.has(x.toolCallId)).toBe(true);
    }
  }

  test("results the review must not see are replaced; the calls and everything else stay", () => {
    const m = conversation(3);
    const seen: string[] = [];
    const d = digestHistory(m, { fence: "f00", omitResult: (tool, args) => (seen.push(`${tool} ${JSON.stringify(args)}`), seen.length === 2) });
    expect(seen).toHaveLength(3);
    const tools = d.filter((x) => x.role === "tool").map(textOf);
    expect(tools[1]).toBe(OMITTED_RESULT);
    expect(tools[0]).toContain("tool-output-f00");
    expect(d.filter((x) => x.role !== "tool")).toEqual(m.filter((x) => x.role !== "tool"));
    expectValid(d);
  });

  test("a short history is returned whole", () => {
    const m = conversation(3);
    expect(digestHistory(m)).toEqual(m);
  });

  test("a long history: the last 24 verbatim, older turns as one summary inside the first user message", () => {
    const m = conversation(20); // 80 messages; the cut at 56 is a user message
    const d = digestHistory(m);
    expect(d).toHaveLength(24);
    const first = d[0]!;
    expect(first.role).toBe("user");
    expect(first.content).toHaveLength(2); // summary part + the user's own text
    const summary = textOf(first);
    expect(summary).toContain("summarised");
    expect(summary).toContain("USER: u0");
    expect(summary).toContain("ASSISTANT[tools: t]");
    expect(summary).toContain("ASSISTANT: a19".replace("a19", "a13"));
    expect(d.slice(1)).toEqual(m.slice(57));
    expectValid(d);
  });

  test("a tail that starts on tool results extends back to the assistant that made the calls; the summary is its own user message", () => {
    const m: Message[] = [userMsg("q1"), asstMsg("r1"), userMsg("q2")];
    m.push({ role: "assistant", content: [{ type: "tool_call", id: "x", name: "t", args: {} }, { type: "tool_call", id: "y", name: "t", args: {} }] });
    m.push(toolMsg("x"), toolMsg("y"), asstMsg("end"));
    const d = digestHistory(m, 2); // the cut falls on toolMsg("y")
    expect(d.map((x) => x.role)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    expect(textOf(d[0]!)).toContain("USER: q1");
    expect(textOf(d[0]!)).toContain("USER: q2");
    expectValid(d);
  });

  test("never begins with a tool result and never has two users in a row, whatever the cut", () => {
    const m = conversation(12);
    for (let tail = 1; tail <= m.length + 2; tail++) expectValid(digestHistory(m, tail));
  });

  test("one long prompt with many big tool results stays bounded", () => {
    const m: Message[] = [userMsg("do the big job")];
    for (let i = 0; i < 50; i++) m.push(asstCall(`k${i}`), toolMsg(`k${i}`, "x".repeat(50_000)));
    m.push(asstMsg("done"));
    expect(size(m)).toBeGreaterThan(2_500_000);
    const d = digestHistory(m);
    expect(size(d)).toBeLessThan(24 * 2300 + 8000);
    expectValid(d);
    expect(d.length).toBeLessThanOrEqual(26);
    const tool = d.find((x) => x.role === "tool")!;
    expect(textOf(tool)).toContain("[... 48000 chars cut for the review]");
    expect(textOf(tool).length).toBeLessThan(2100);
  });

  test("the main history is not modified", () => {
    const m: Message[] = [userMsg("q"), asstCall("k"), toolMsg("k", "y".repeat(10_000)), asstMsg("a")];
    const copy = structuredClone(m);
    digestHistory(m, 3);
    expect(m).toEqual(copy);
  });

  test("results under the cap are untouched", () => {
    const m = [userMsg("q"), asstCall("k"), toolMsg("k", "short"), asstMsg("a")];
    expect(digestHistory(m)).toEqual(m);
  });

  test("BUG-39: tool-call arguments are cut, images become [image], thinking is dropped; the input is untouched", () => {
    const bigArgs = { path: "a.txt", content: "x".repeat(50_000) };
    const image = { type: "image" as const, data: "A".repeat(2_000_000), mediaType: "image/png" };
    const m: Message[] = [
      { role: "user", content: [{ type: "text", text: "look" }, image] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "secret reasoning ".repeat(500) },
          { type: "tool_call", id: "w", name: "write", args: bigArgs },
        ],
      },
      { role: "tool", toolCallId: "w", content: [{ type: "text", text: "ok" }, image], isError: false },
      asstMsg("done"),
    ];
    const before = JSON.stringify(m);
    const d = digestHistory(m);
    expect(JSON.stringify(m)).toBe(before); // never mutated
    const json = JSON.stringify(d);
    expect(json.length).toBeLessThan(6000);
    expect(json).not.toContain("AAAAAAAAAA");
    expect(json).toContain("[image]");
    expect(json).not.toContain("secret reasoning");
    const call = (d[1] as { content: { type: string; args?: { content?: string; path?: string } }[] }).content.find(
      (c) => c.type === "tool_call",
    )!;
    expect(call.args?.path).toBe("a.txt");
    expect(call.args?.content!.length).toBeLessThan(2200);
    expectValid(d);
  });

  test("an assistant message that held only thinking keeps a placeholder so the roles stay valid", () => {
    const m: Message[] = [userMsg("q"), { role: "assistant", content: [{ type: "thinking", text: "hmm" }] }, userMsg("next")];
    const d = digestHistory(m);
    expect(JSON.stringify(d)).not.toContain("hmm");
    expect(d.map((x) => x.role)).toEqual(["user", "assistant", "user"]);
  });

  test("the summary of a very long session is capped and keeps the most recent lines", () => {
    const m: Message[] = [];
    for (let i = 0; i < 500; i++) m.push(userMsg(`prompt number ${i} ${"z".repeat(250)}`), asstMsg(`answer ${i}`));
    const d = digestHistory(m);
    const summary = textOf(d[0]!).split("\n").slice(0, -1); // minus the user's own text line(s)
    const text = textOf(d[0]!);
    expect(text.length).toBeLessThan(6000 + 600);
    expect(text).toContain("earlier lines left out");
    expect(text).toContain("prompt number 487"); // recent older turns are kept
    expect(text).not.toContain("prompt number 3 ");
    expect(summary.length).toBeGreaterThan(5);
    expectValid(d);
  });

  test("newlines in older turns are flattened and long text is cut", () => {
    const m: Message[] = [userMsg("line1\nline2 " + "w".repeat(500)), asstMsg("a\nb"), ...conversation(10)];
    const t = textOf(digestHistory(m, 4)[0]!);
    expect(t).toContain("USER: line1 line2 ");
    expect(t).toContain("ASSISTANT: a b");
    expect(t).not.toContain("w".repeat(400));
  });

  test("a trailing call without a result is repaired so the digest is valid", () => {
    const d = digestHistory([userMsg("q"), asstCall("x")]);
    expect(d.map((x) => x.role)).toEqual(["user", "assistant", "tool"]);
    const last = d[2];
    expect(last?.role === "tool" && last.isError).toBe(true);
  });

  test("an empty history stays empty", () => {
    expect(digestHistory([])).toEqual([]);
  });
});

describe("buildReviewPrompt", () => {
  test("each kind has its own text and always allows the 'nothing to save' reply", () => {
    const memory = buildReviewPrompt("memory", ["read", "recall"]);
    const skill = buildReviewPrompt("skill", ["read", "skill_manage"]);
    const combined = buildReviewPrompt("combined", ["read"]);
    expect(memory).toContain("long-term memory");
    expect(skill).toContain("skill library");
    expect(combined).toContain("two places");
    for (const p of [memory, skill, combined]) expect(p).toContain(NOTHING_TO_SAVE);
    expect(memory).not.toContain("skill_manage");
  });

  test("says which tools exist and keeps the lesson rules (durable, grounded, no secrets)", () => {
    const p = buildReviewPrompt("memory", ["read", "recall", "remember"]);
    expect(p).toContain("You can only call these tools: read, recall, remember.");
    expect(p).toContain("durable");
    expect(p).toContain("grounded");
    expect(p).toContain("secrets");
    expect(buildReviewPrompt("skill", [])).toContain("tools: none");
    expect(p.toLowerCase()).not.toContain("ingatan");
  });
});
