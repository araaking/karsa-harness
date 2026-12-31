import { describe, expect, test } from "bun:test";
import { join, sep } from "node:path";
import { shortCwd } from "../../src/cli/frontends/chat/chat-format";
import { createRenderer, explainStop, formatDuration } from "../../src/cli/ui/render";
import { visibleLength } from "../../src/cli/ui/tui";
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

describe("diffs of a finished tool call", () => {
  const diffs = { diffs: [{ path: "a.ts", oldText: "const a = 1;", newText: "const a = 2;" }] };
  const shown = (toolName: string, details?: unknown): string => {
    const { r, info } = setup({ pretty: true });
    r.listener(toolEnd({ toolName, result: { content: [], ...(details !== undefined ? { details } : {}) } }));
    return info.text();
  };

  test.each(["edit", "write", "Edit", "Write", "MultiEdit", "apply_change"])("%s: a result with details.diffs shows them", (name) => {
    expect(shown(name, diffs)).toContain("- const a = 1;");
    expect(shown(name, diffs)).toContain("+ const a = 2;");
  });

  test("nothing is added for a result without diffs, or with the unified-diff string of write", () => {
    expect(shown("Edit")).not.toContain("│");
    expect(shown("write", { diff: "--- a\n+++ b", truncated: false })).not.toContain("│");
  });
});

describe("foreign text is cleaned before it is written", () => {
  const evil = "\x1b]52;c;ZXZpbA==\x07\x1b]0;owned\x07\x1b[1A\x1b[2Kx\x9b2J";
  const run = (extra: Parameters<typeof setup>[0]) => {
    const { r, text, info } = setup({ showThinking: true, describe: () => `Run: ${evil}\nsecond`, memoryLabel: evil, ...extra });
    const update = (type: "text_delta" | "thinking_delta", value: string) =>
      r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type, text: value } });
    r.listener({ type: "agent_start" });
    for (const type of ["text_delta", "thinking_delta"] as const) {
      update(type, "a\x1b[");
      update(type, `2Kb ${evil}\n`);
    }
    r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: `bash${evil}`, args: {} });
    r.listener(toolEnd({ isError: true, result: { content: [{ type: "text", text: `boom ${evil}` }] } }));
    r.listener({ type: "tool_execution_start", toolCallId: "d", toolName: "edit", args: {} });
    r.listener(toolEnd({ toolCallId: "d", toolName: "edit", result: { content: [], details: { diff: { oldText: evil, newText: `new\t${evil}` } } } }));
    r.listener({ type: "agent_end", stopReason: "error", error: `bad ${evil}` });
    r.dispose?.();
    return text.text() + info.text();
  };

  test.each([
    ["plain", { color: false }],
    ["pretty", { color: true, pretty: true }],
  ])("%s", (_name, extra) => {
    const out = run(extra);
    expect(out).not.toContain("\x1b]");
    expect(out).not.toContain("\x1b[2K" + "x");
    expect(out).not.toContain("\x1b[1A");
    expect(out).not.toContain("2J");
    expect(out).not.toContain("\x9b");
    expect(out).not.toContain("\x07");
    expect(out).toContain("ab x");
  });

  test("a tool row is cut to the terminal width, so the finished row replaces it", () => {
    const info = Object.assign(capture(), { columns: 60 });
    const r = createRenderer({ info, color: true, pretty: true, describe: () => `Run: ${"✅ x".repeat(60)}`, costOf: () => 0, maxTurns: 5, now: () => 0 });
    r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: {} });
    const start = info.text();
    r.listener(toolEnd({ durationMs: 5 }));
    const end = info.text().slice(start.length);
    expect(visibleLength(start)).toBeLessThan(60);
    expect(end.startsWith("\r\x1b[K")).toBe(true);
    expect(visibleLength(end.slice(4).trimEnd())).toBeLessThan(60);
    expect(end).toContain("(5ms)");
  });
});

describe("formatDuration", () => {
  test("ms, seconds, minutes", () => {
    expect(formatDuration(12)).toBe("12ms");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(125_000)).toBe("2m05s");
  });
});

describe("frameMs: streamed text is written at most once per frame", () => {
  /** A clock for `frameMs` that moves only when told to. */
  function frames() {
    let at = 0;
    let due: { at: number; run: () => void } | undefined;
    return {
      clock: {
        now: () => at,
        after(ms: number, run: () => void) {
          const mine = { at: at + ms, run };
          due = mine;
          return () => {
            if (due === mine) due = undefined;
          };
        },
      },
      advance(ms: number) {
        at += ms;
        if (due === undefined || due.at > at) return;
        const { run } = due;
        due = undefined;
        run();
      },
      armed: () => due !== undefined,
    };
  }
  /** A stream that keeps each write apart. */
  function writes() {
    const list: string[] = [];
    return { list, write: (chunk: string) => void list.push(chunk) };
  }
  type Stream = { write: (chunk: string) => unknown };
  const create = (text: Stream, info: Stream, extra: Partial<Parameters<typeof createRenderer>[0]> = {}) =>
    createRenderer({
      text,
      info,
      color: true,
      pretty: true,
      describe: () => undefined,
      costOf: () => 0,
      maxTurns: 5,
      now: () => 0,
      showThinking: true,
      ...extra,
    });
  function paced() {
    const out = writes();
    const f = frames();
    return { out, f, r: create(out, out, { frameMs: 33, frameClock: f.clock }) };
  }
  type Renderer = ReturnType<typeof createRenderer>;
  const delta = (r: Renderer, type: "text_delta" | "thinking_delta", text: string) =>
    r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type, text } });
  const say = (r: Renderer, text: string) => delta(r, "text_delta", text);

  test("the first piece goes out at once, later ones together when the frame ends", () => {
    const { r, out, f } = paced();
    say(r, "one ");
    expect(out.list).toEqual(["one "]);
    expect(f.armed()).toBe(false);
    say(r, "two ");
    say(r, "three ");
    expect(out.list).toEqual(["one "]);
    expect(f.armed()).toBe(true);
    f.advance(33);
    expect(out.list).toEqual(["one ", "two three "]);
    expect(f.armed()).toBe(false);
    // Quiet for a frame: the next piece is not held.
    f.advance(33);
    say(r, "four ");
    expect(out.list).toEqual(["one ", "two three ", "four "]);
    expect(f.armed()).toBe(false);
  });

  test("more than 16 KB held is written without waiting", () => {
    const { r, out, f } = paced();
    say(r, "a ");
    say(r, "b".repeat(16 * 1024 + 1));
    expect(out.list).toHaveLength(2);
    expect(f.armed()).toBe(false);
  });

  const after: [string, (r: Renderer) => void][] = [
    ["a tool row", (r) => r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} })],
    ["a retry", (r) => r.listener({ type: "retry", attempt: 1, max: 3, delayMs: 1000 })],
    ["the end of the turn", (r) => r.listener({ type: "agent_end", stopReason: "end_turn" })],
    ["the end of the message", (r) => r.listener({ type: "message_end", message: { role: "assistant", content: [] } })],
    ["breakLine", (r) => r.breakLine()],
    ["flush", (r) => r.flush()],
    ["dispose", (r) => r.dispose?.()],
  ];
  test.each(after)("held text goes out first, and no timer stays: %s", (_name, act) => {
    const { r, out, f } = paced();
    say(r, "first ");
    say(r, "held");
    act(r);
    expect(out.list[1]).toStartWith("held");
    expect(f.armed()).toBe(false);
  });

  /** Text, thinking, tools, a retry, a compaction and a failed end; a number is time passing. */
  const script = (r: Renderer, pass: (ms: number) => void) => {
    const think = (text: string) => delta(r, "thinking_delta", text);
    const text = (...pieces: string[]) => pieces.forEach((p) => say(r, p));
    r.listener({ type: "agent_start" });
    r.listener({ type: "turn_start" });
    think("plan ");
    think("it\n");
    pass(40);
    think("more");
    think(" thought");
    text("Some **bo", "ld** and ", "`co", "de` text\n");
    pass(10);
    text("```js\n", "const a", " = 1;\n", "```\n", "- item ", "one\n", "| a | b");
    pass(40);
    r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "edit", args: {} });
    r.listener(toolEnd({ toolName: "edit", durationMs: 3, result: { content: [], details: { diff: { oldText: "a", newText: "b" } } } }));
    r.listener({ type: "turn_start" });
    text("After ", "the ", "tool ");
    r.listener({ type: "retry", attempt: 1, max: 3, delayMs: 2000, status: 529 });
    text("again ", "and ");
    think("hm ");
    text("back ");
    r.listener({ type: "compaction", droppedMessages: 3, summary: "s" });
    text("last ", "*words");
    r.listener(assistant(usage(10, 5)));
    r.listener({ type: "agent_end", stopReason: "error", error: "HTTP 500" });
    r.dispose?.();
  };

  test.each([
    ["one stream for text and info, as in chat", true],
    ["separate streams", false],
  ])("the output is the same as without frameMs, in fewer writes: %s", (_name, shared) => {
    const run = (frameMs: number | undefined) => {
      const text = writes();
      const info = shared ? text : writes();
      const f = frames();
      script(create(text, info, frameMs === undefined ? {} : { frameMs, frameClock: f.clock }), f.advance);
      return { text: text.list, info: info.list };
    };
    const plain = run(undefined);
    const merged = run(33);
    expect(merged.text.join("")).toBe(plain.text.join(""));
    expect(merged.info.join("")).toBe(plain.info.join(""));
    expect(merged.text.length).toBeLessThan(plain.text.length);
  });

  test("without frameMs each piece is its own write", () => {
    const out = writes();
    const r = create(out, out);
    say(r, "one ");
    say(r, "two ");
    expect(out.list).toEqual(["one ", "two "]);
  });

  test("a write that fails when the frame ends is thrown by the next event, not by the timer", () => {
    let broken = false;
    const out = {
      write: () => {
        if (broken) throw new Error("EPIPE");
      },
    };
    const f = frames();
    const r = create(out, out, { frameMs: 33, frameClock: f.clock });
    say(r, "one ");
    say(r, "two ");
    broken = true;
    expect(() => f.advance(33)).not.toThrow();
    broken = false;
    expect(() => r.listener({ type: "turn_start" })).toThrow("EPIPE");
    expect(() => r.listener({ type: "turn_start" })).not.toThrow();
    r.dispose?.();
  });
});

describe("shortCwd (BUG-73)", () => {
  test("shortens only the home folder and what is inside it, not a sibling that starts like it", () => {
    const home = join(sep, "home", "a");
    expect(shortCwd(home, home)).toBe("~");
    expect(shortCwd(join(home, "p"), home)).toBe(`~${sep}p`);
    expect(shortCwd(join(sep, "home", "a2", "p"), home)).toBe(join(sep, "home", "a2", "p"));
  });
});
