// F2-15 (TTSR-lite) and review finding #28.

import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compileStreamRules, type CompiledStreamRule } from "../../src/core";
import { createPathRules } from "../../src/prompt/path-rules";
import { makeTmp } from "../tools/helpers";
import { createStreamRuleMatcher } from "../../src/core/repetition";
import { entriesOfType, makeAgent, textOfMessage, toolWith, ok } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";
import type { StreamEvent } from "../../src/llm/types";

const rule = (over: Partial<{ pattern: string; scope: "args" | "text"; interrupt: boolean }> = {}): CompiledStreamRule[] =>
  compileStreamRules([
    { id: "r", pattern: "FORBIDDEN", scope: "text", interrupt: false, message: "[rule] do not say it", ...over },
  ]);

const reminders = (h: ReturnType<typeof makeAgent>) =>
  h.agent.messages.filter((m) => m.role === "user" && textOfMessage(m).startsWith("[rule]")).length;

describe("stream rules", () => {
  test("a match across a delta boundary", () => {
    const m = createStreamRuleMatcher(rule());
    expect(m.push("text", "this is FORB")).toEqual([]);
    expect(m.push("text", "IDDEN here")).toHaveLength(1);
    expect(m.push("text", "FORBIDDEN")).toEqual([]);
  });

  test("an interrupt rule fires at most once per prompt, not on every model call", async () => {
    const h = makeAgent(Array.from({ length: 12 }, () => textReply("FORBIDDEN word")), {
      streamRules: rule({ interrupt: true }),
      limits: { maxTurns: 10 },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(2);
    expect(reminders(h)).toBe(1);
  });

  test("an interrupt fires again in the next prompt", async () => {
    const h = makeAgent([textReply("FORBIDDEN"), textReply("ok"), textReply("FORBIDDEN"), textReply("ok")], {
      streamRules: rule({ interrupt: true }),
    });
    await h.agent.prompt("one");
    await h.agent.prompt("two");
    expect(reminders(h)).toBe(2);
    expect(h.llm.calls).toBe(4);
  });

  test("an interrupt discards the partial tool call and logs the injected message", async () => {
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "write", args: { content: "FORBIDDEN" } }]), textReply("sorry")],
      { streamRules: rule({ scope: "args", interrupt: true }), tools: [toolWith("write", async () => ok("x"))] },
    );
    await h.agent.prompt("go");
    expect(h.agent.messages.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    expect(entriesOfType(h.sink.entries, "tool/call")).toHaveLength(0);
    expect(entriesOfType(h.sink.entries, "user/message").map((e) => (e as { data?: { text: string } }).data!.text)).toEqual(["go", "[rule] do not say it"]);
  });

  test("a non-interrupt reminder on a final answer is delivered with the next prompt, not dropped", async () => {
    const h = makeAgent([textReply("FORBIDDEN word"), textReply("next")], { streamRules: rule() });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(1);
    await h.agent.prompt("again");
    expect(reminders(h)).toBe(1);
    const sent = h.llm.requests[1]!.messages.map(textOfMessage);
    expect(sent.slice(-2)).toEqual(["again", "[rule] do not say it"]);
  });

  test("a non-interrupt reminder before another turn is delivered in the same prompt", async () => {
    const turns: StreamEvent[][] = [toolCallTurn([{ id: "c1", name: "t", args: {} }], { text: "FORBIDDEN" }), textReply("fine")];
    const h = makeAgent(turns, { streamRules: rule(), tools: [toolWith("t", async () => ok("x"))] });
    await h.agent.prompt("go");
    expect(reminders(h)).toBe(1);
  });
});

describe("pathological rule patterns", () => {
  const spec = (pattern: string) => ({ id: pattern, pattern, scope: "text" as const, interrupt: false, message: "m" });

  test("nested quantifiers and repeated alternations are rejected, ordinary patterns compile", () => {
    const skipped: string[] = [];
    const bad = ["(a+)+$", "((a+))+b", "(a|a)*$", "(?:\\d|\\d\\d)+x", "(x*){10}y", "a*a*a*a*b", "(.*,){18}P"];
    expect(compileStreamRules(bad.map(spec), (m) => skipped.push(m))).toEqual([]);
    expect(skipped).toHaveLength(bad.length);
    const good = ["rm\\s+-rf", "(?:\\.\\./)+", "git push (-f|--force)", "[+*]{3}", "\\(a+\\)+", "password\\s*=\\s*\\S+", "a.*b"];
    expect(compileStreamRules(good.map(spec))).toHaveLength(good.length);
  });

  test("over-long and invalid patterns are skipped with a warning", () => {
    const skipped: string[] = [];
    expect(compileStreamRules([spec("x".repeat(201)), spec("(")], (m) => skipped.push(m))).toEqual([]);
    expect(skipped).toHaveLength(2);
  });

  test("an accepted rule stays quick on a long stream", () => {
    const m = createStreamRuleMatcher(compileStreamRules([spec("rm\\s+-rf\\s+/")]));
    const started = performance.now();
    for (let i = 0; i < 2000; i++) m.push("text", "rm   -r   x ");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("where stream rules come from", () => {
  test("`.agents/rules` of a trusted folder only", async () => {
    const tmp = await makeTmp();
    try {
      await mkdir(join(tmp.dir, ".agents", "rules"), { recursive: true });
      await writeFile(
        join(tmp.dir, ".agents", "rules", "no-force.md"),
        "---\nstream: push --force\nscope: text\ninterrupt: true\n---\nNever force-push.\n",
      );
      const rules = (trusted: boolean) => createPathRules({ root: tmp.dir, trusted, onWarning: () => {} }).streamRules();
      expect(rules(false)).toEqual([]);
      expect(rules(true)).toMatchObject([{ pattern: "push --force", scope: "text", interrupt: true }]);
      expect(compileStreamRules(rules(true))).toHaveLength(1);
    } finally {
      await tmp.cleanup();
    }
  });
});
