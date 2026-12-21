import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli";
import { filterToolsForMode } from "../../src/cli/session/session";
import { createSubagentTool } from "../../src/cli/session/subagent";
import type { Tool } from "../../src/core";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const names = (tools: readonly { name: string }[]) => tools.map((t) => t.name);

describe("filterToolsForMode", () => {
  const tools = [
    { name: "read", readOnly: true },
    { name: "write" },
    { name: "bash" },
    { name: "recall", readOnly: true },
    { name: "remember" },
    { name: "subagent" },
  ] as unknown as Tool[];

  test("minimal keeps only read-only tools; standard and parallel keep everything", () => {
    expect(names(filterToolsForMode(tools, "minimal"))).toEqual(["read", "recall"]);
    expect(names(filterToolsForMode(tools, "standard"))).toEqual(["read", "write", "bash", "recall", "remember", "subagent"]);
    expect(names(filterToolsForMode(tools, "parallel"))).toEqual(["read", "write", "bash", "recall", "remember", "subagent"]);
  });
});

describe("karsa run --mode", () => {
  test("minimal offers only read-only tools to the model", async () => {
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x", "--mode", "minimal"], h.deps)).toBe(0);
    expect(names(h.llm.requests[0]!.tools)).toEqual(["read", "grep", "glob", "ls", "todo", "skill_view", "skills_list"]);
  });

  test("an unknown mode is a usage error", async () => {
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x", "--mode", "turbo"], h.deps)).toBe(2);
    expect(h.err.text()).toContain("--mode must be one of");
  });

  test("the config [mode] default applies when no flag is given", async () => {
    await writeTestConfig(sb, { extra: "[mode]\ndefault = \"minimal\"\n" });
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(names(h.llm.requests[0]!.tools)).not.toContain("bash");
  });
});

describe("the subagent tool in a chat", () => {
  test("delegates, answers the permission question, and folds the child answer back in", async () => {
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "s1", name: "subagent", args: { prompt: "find the deploy steps" } }]),
        textReply("child answer: build then push"),
        textReply("parent final"),
      ],
      stdin: scriptedStdin(["delegate it", "y", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Subagent: find the deploy steps");
    expect(out).toContain("parent final");
    // The child's answer reaches the parent model as the tool result (with its footer).
    const parentSecond = JSON.stringify(h.llm.requests[2]!.messages);
    expect(parentSecond).toContain("child answer: build then push");
    expect(parentSecond).toContain("[subagent: 1 model call, cost unknown]");
    // The child's one request: only the delegated prompt, and no subagent tool for itself.
    const childReq = h.llm.requests[1]!;
    expect(JSON.stringify(childReq.messages)).toContain("find the deploy steps");
    expect(names(childReq.tools)).not.toContain("subagent");
    expect(names(childReq.tools)).toContain("read");
  });

  test("with [subagent] enabled = false the tool is not offered", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nenabled = false\n" });
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(names(h.llm.requests[0]!.tools)).not.toContain("subagent");
  });

  test("in minimal mode the subagent tool is not offered either", async () => {
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x", "--mode", "minimal"], h.deps)).toBe(0);
    expect(names(h.llm.requests[0]!.tools)).not.toContain("subagent");
  });
});

describe("subagent stop reasons (BUG-19)", () => {
  const run = (stopReason: "end_turn" | "max_turn_requests" | "max_tokens" | "refusal" | "error" | "cancelled") =>
    createSubagentTool(async () => ({ text: "half done", modelCalls: 3, costUsd: undefined, stopReason })).execute(
      "id",
      { prompt: "go" },
      new AbortController().signal,
    );
  const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

  test("a normal finish is not an error and has no stop note", async () => {
    const r = await run("end_turn");
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).not.toContain("stopped:");
  });

  test.each(["max_turn_requests", "max_tokens", "refusal", "error", "cancelled"] as const)(
    "%s is an error and the footer names the reason",
    async (reason) => {
      const r = await run(reason);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(`stopped: ${reason}`);
      expect(textOf(r)).toContain("half done");
    },
  );
});
