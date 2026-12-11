import { describe, expect, test } from "bun:test";
import { createRenderer, explainStop, formatDuration } from "../../src/cli/render";
import type { AgentEvent, StopReason } from "../../src/core";
import type { Usage } from "../../src/llm";
import { capture } from "./helpers";

const usage = (input: number, output: number, cacheRead = 0): Usage => ({ input, output, cacheRead, cacheWrite: 0 });

function setup(extra: Partial<Parameters<typeof createRenderer>[0]> = {}) {
  const text = capture();
  const info = capture();
  let t = 0;
  const r = createRenderer({
    text,
    info,
    color: false,
    describe: (name, args) => (name === "bash" ? `Run: ${(args as { command: string }).command}` : undefined),
    costOf: (u) => (u.input + u.output) * 0.001,
    contextWindow: 1000,
    maxTurns: 50,
    now: () => (t += 500),
    ...extra,
  });
  return { r, text, info };
}

const assistant = (u: Usage): AgentEvent => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: "x" }], usage: u },
});
const toolEnd = (over: Partial<Extract<AgentEvent, { type: "tool_execution_end" }>>): AgentEvent => ({
  type: "tool_execution_end",
  toolCallId: "c",
  toolName: "bash",
  result: { content: [] },
  isError: false,
  ...over,
});

describe("explainStop", () => {
  const base = { maxTurns: 50 };
  test("end_turn needs no sentence; every other reason has one", () => {
    expect(explainStop("end_turn", base)).toBeUndefined();
    const reasons: StopReason[] = ["max_tokens", "max_turn_requests", "refusal", "cancelled", "error"];
    for (const r of reasons) expect(explainStop(r, base)).toMatch(/\w+ \w+ \w+/);
  });
  test("step limit and cost limit are told apart", () => {
    expect(explainStop("max_turn_requests", { maxTurns: 12 })).toContain("step limit of 12");
    expect(explainStop("max_turn_requests", { maxTurns: 12, detail: "max_cost", maxCostUsd: 2 })).toContain("cost limit of $2");
  });
  test("context-nearly-full says to start a new session; a plain max_tokens does not", () => {
    expect(explainStop("max_tokens", { ...base, detail: "context_limit" })).toContain("new session");
    expect(explainStop("max_tokens", base)).toContain("output limit");
  });
  test("refusal and error carry their detail", () => {
    expect(explainStop("refusal", { ...base, detail: "policy" })).toContain("policy");
    expect(explainStop("error", { ...base, error: "HTTP 500" })).toContain("HTTP 500");
    expect(explainStop("cancelled", base)).toContain("Cancelled");
  });
});

describe("renderer", () => {
  test("streams text, then one line per tool and a status line", () => {
    const { r, text, info } = setup();
    r.listener({ type: "agent_start" });
    r.listener({ type: "turn_start" });
    r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type: "text_delta", text: "Let me " } });
    r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type: "text_delta", text: "check." } });
    r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "git status" } });
    r.listener(toolEnd({ durationMs: 12 }));
    r.listener(assistant(usage(100, 20, 50)));
    r.listener({ type: "agent_end", stopReason: "end_turn" });
    expect(text.text()).toBe("Let me check.\n");
    // The open text line is closed before the tool line (on the text stream).
    const lines = info.text().split("\n");
    expect(lines[0]).toBe("> bash: Run: git status");
    expect(lines[1]).toBe("  ok (12ms)");
    expect(lines[2]).toBe("[1 model call | context 150 / 1,000 (15%) | tokens in 100 / out 20, cached 50 | cost $0.1200 | 500ms]");
  });

  test("a tool without a summary shows just its name; the first error line is shown", () => {
    const { r, info } = setup();
    r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} });
    r.listener(toolEnd({ toolName: "read", isError: true, durationMs: 3, result: { content: [{ type: "text", text: "\nENOENT: no such file\nstack..." }] } }));
    expect(info.text()).toBe("> read\n  error (3ms): ENOENT: no such file\n");
  });

  describe("bash failures", () => {
    const bashErr = (text: string, details?: unknown, durationMs = 6200) =>
      toolEnd({ toolName: "bash", isError: true, durationMs, result: { content: [{ type: "text", text }], ...(details !== undefined ? { details } : {}) } });
    const render = (ev: AgentEvent): string => {
      const { r, info } = setup();
      r.listener(ev);
      return info.text();
    };

    test("shows the exit code from details, not the first output line", () => {
      const out = render(bashErr(".\nsrc\n[exit 128, 6.2s]", { exitCode: 128, durationS: 6.2, timedOut: false }));
      expect(out).toBe("  error (6.2s): exit 128\n");
    });

    test("falls back to the [exit RC, Ns] suffix when there are no details", () => {
      expect(render(bashErr(".\n[exit 2, 6.2s]"))).toBe("  error (6.2s): exit 2\n");
    });

    test("a timeout and an interruption are named", () => {
      expect(render(bashErr("partial\n[killed after 30s timeout]", { exitCode: null, timedOut: true }, 30000))).toBe("  error (30.0s): timed out after 30s\n");
      expect(render(bashErr("partial\n[interrupted]", { exitCode: null, timedOut: false }, 1000))).toBe("  error (1.0s): interrupted\n");
    });

    test("a bash result without any status keeps the first-line summary", () => {
      expect(render(bashErr("Invalid arguments: command is required"))).toBe("  error (6.2s): Invalid arguments: command is required\n");
    });

    test("other tools keep the first-line summary even if the text looks like a bash status", () => {
      expect(render(toolEnd({ toolName: "read", isError: true, durationMs: 3, result: { content: [{ type: "text", text: "boom\n[exit 1, 1.0s]" }] } }))).toBe("  error (3ms): boom\n");
    });
  });

  test("permission denials say 'denied' with the reason", () => {
    const { r, info } = setup();
    r.listener(
      toolEnd({
        isError: true,
        result: {
          content: [
            {
              type: "text",
              text: "Permission denied: needs approval, and nobody is present to give it. Do not retry the same call; choose a different approach or ask the user.",
            },
          ],
        },
      }),
    );
    expect(info.text()).toBe("  denied: needs approval, and nobody is present to give it\n");
  });

  test("unknown cost and unknown window are said so, never zero", () => {
    const { r, info } = setup({ costOf: () => undefined, contextWindow: undefined });
    r.listener({ type: "agent_start" });
    r.listener({ type: "turn_start" });
    r.listener(assistant(usage(10, 5)));
    r.listener({ type: "agent_end", stopReason: "end_turn" });
    expect(info.text()).toContain("context 10 / unknown");
    expect(info.text()).toContain("cost unknown");
    expect(info.text()).not.toContain("$0");
  });

  test("the memory label ends the status line; counters reset for each prompt", () => {
    const { r, info } = setup({ memoryLabel: "mem: a / b" });
    for (let i = 0; i < 2; i++) {
      r.listener({ type: "agent_start" });
      r.listener({ type: "turn_start" });
      r.listener(assistant(usage(10, 5)));
      r.listener({ type: "agent_end", stopReason: "end_turn" });
    }
    const statuses = info.text().trim().split("\n");
    expect(statuses).toHaveLength(2);
    for (const s of statuses) {
      expect(s.startsWith("[1 model call | ")).toBe(true);
      expect(s.endsWith(" | mem: a / b]")).toBe(true);
    }
  });

  test("a stop reason other than end_turn prints one sentence before the status line", () => {
    const { r, info } = setup();
    r.listener({ type: "agent_start" });
    r.listener({ type: "agent_end", stopReason: "max_turn_requests" });
    const lines = info.text().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("step limit of 50");
    expect(lines[1]!.startsWith("[0 model calls")).toBe(true);
  });

  test("colour only when asked for", () => {
    const plain = setup();
    const coloured = setup({ color: true });
    for (const { r } of [plain, coloured]) {
      r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} });
      r.listener({ type: "agent_end", stopReason: "cancelled" });
    }
    expect(plain.info.text()).not.toContain("\x1b[");
    expect(coloured.info.text()).toContain("\x1b[");
  });

  test("without a text stream nothing is streamed (run mode prints the final text itself)", () => {
    const info = capture();
    const r = createRenderer({ info, color: false, describe: () => undefined, costOf: () => undefined, maxTurns: 1, now: () => 0 });
    r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type: "text_delta", text: "secret answer" } });
    r.listener({ type: "agent_end", stopReason: "end_turn" });
    expect(info.text()).not.toContain("secret answer");
  });
});

describe("formatDuration", () => {
  test("ms, seconds, minutes", () => {
    expect(formatDuration(12)).toBe("12ms");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(125_000)).toBe("2m05s");
  });
});
