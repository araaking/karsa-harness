import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { filterToolsForMode } from "../../src/cli/session/session";
import { createSubagentTool } from "../../src/cli/session/subagent";
import type { Tool } from "../../src/core";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import type { StreamEvent } from "../../src/llm/types";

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

// BUG-51: every agent has its own view of what it has read, so one model's read or write never
// makes a file look current to another.
describe("subagent file freshness (BUG-51)", () => {
  const notes = () => join(sb.cwd, "notes.md");
  const content = () => readFileSync(notes(), "utf8");
  beforeEach(() => {
    writeFileSync(notes(), "v1\n");
  });

  /** A turn that does something (the user edits a file, say) before the model answers. */
  const doing = (act: () => unknown, events: StreamEvent[]): Turn => () =>
    (async function* () {
      await act();
      yield* events;
    })();
  const call = (id: string, name: string, args: unknown) => toolCallTurn([{ id, name, args }]);
  const readNotes = (id: string) => call(id, "read", { path: "notes.md" });
  const writeNotes = (id: string) => call(id, "write", { path: "notes.md", content: "parent text\n" });
  const delegate = call("s1", "subagent", { prompt: "look at notes.md" });

  async function run(turns: Turn[], ...flags: string[]) {
    const h = makeHarness(sb, { turns });
    expect(await runCli(["run", "-p", "go", "--allow-all", ...flags], h.deps)).toBe(0);
    return h;
  }
  /** The result a model was sent for one of its calls. */
  function resultOf(h: Awaited<ReturnType<typeof run>>, id: string): { isError: boolean; text: string } {
    for (const request of h.llm.requests) {
      for (const m of request.messages) {
        if (m.role === "tool" && m.toolCallId === id) {
          return { isError: m.isError === true, text: m.content.map((c) => (c.type === "text" ? c.text : "")).join("") };
        }
      }
    }
    throw new Error(`no result for ${id}`);
  }

  test("a sub-agent's read does not refresh the parent: a user edit in between still refuses the write", async () => {
    const h = await run([
      readNotes("p1"),
      doing(() => writeFileSync(notes(), "user edit\n"), delegate),
      readNotes("c1"),
      textReply("looked"),
      writeNotes("p2"),
      textReply("end"),
    ]);
    expect(resultOf(h, "c1").text).toContain("user edit");
    expect(resultOf(h, "p2")).toMatchObject({ isError: true });
    expect(resultOf(h, "p2").text).toContain("read it again");
    expect(content()).toBe("user edit\n");
  });

  test("a sub-agent's edit makes the file stale for the parent", async () => {
    const h = await run([
      readNotes("p1"),
      delegate,
      readNotes("c1"),
      call("c2", "edit", { path: "notes.md", oldText: "v1", newText: "child text" }),
      textReply("changed"),
      writeNotes("p2"),
      textReply("end"),
    ]);
    expect(resultOf(h, "c2").isError).toBe(false);
    expect(resultOf(h, "p2").text).toContain("read it again");
    expect(content()).toBe("child text\n");
  });

  test("a sub-agent cannot overwrite a file that only the parent has read", async () => {
    const h = await run([readNotes("p1"), delegate, writeNotes("c1"), textReply("tried"), textReply("end")]);
    expect(resultOf(h, "c1")).toMatchObject({ isError: true });
    expect(resultOf(h, "c1").text).toContain("you have not read it");
    expect(content()).toBe("v1\n");
  });

  test("the parent cannot overwrite a file that only a sub-agent has read", async () => {
    const h = await run([delegate, readNotes("c1"), textReply("looked"), writeNotes("p1"), textReply("end")]);
    expect(resultOf(h, "p1").text).toContain("you have not read it");
    expect(content()).toBe("v1\n");
  });

  /** Two sub-agents of one parallel turn; their replies are chosen by the task each was given. */
  function twins(child: (who: "A" | "B", done: number) => { events: StreamEvent[]; wait?: () => Promise<void> }): Turn[] {
    const router: Turn = (request) => {
      const first = JSON.stringify(request.messages[0]);
      const done = request.messages.filter((m) => m.role === "tool").length;
      const who = first.includes("task-A") ? "A" : first.includes("task-B") ? "B" : undefined;
      const reply: { events: StreamEvent[]; wait?: () => Promise<void> } = who
        ? child(who, done)
        : {
            events:
              done === 0
                ? toolCallTurn([
                    { id: "sA", name: "subagent", args: { prompt: "task-A" } },
                    { id: "sB", name: "subagent", args: { prompt: "task-B" } },
                  ])
                : textReply("end"),
          };
      return (async function* () {
        await reply.wait?.();
        yield* reply.events;
      })();
    };
    return Array.from({ length: 8 }, () => router);
  }

  test("two parallel sub-agents cannot silently overwrite each other's change", async () => {
    let arrived = 0;
    let open: () => void = () => {};
    const both = new Promise<void>((resolve) => (open = resolve));
    const h = await run(
      twins((who, done) => {
        if (done === 0) return { events: readNotes(`r${who}`) };
        if (done > 1) return { events: textReply("done") };
        // Neither writes before both have read the same text.
        return {
          events: call(`w${who}`, "write", { path: "notes.md", content: `from ${who}\n` }),
          wait: () => {
            if (++arrived === 2) open();
            return both;
          },
        };
      }),
      "--mode",
      "parallel",
    );
    const results = (["A", "B"] as const).map((who) => ({ who, ...resultOf(h, `w${who}`) }));
    const landed = results.filter((r) => !r.isError);
    expect(landed).toHaveLength(1);
    expect(results.find((r) => r.isError)!.text).toContain("read it again");
    expect(content()).toBe(`from ${landed[0]!.who}\n`);
  });

  test("two parallel sub-agents creating the same file: the second one is refused", async () => {
    const h = await run(
      twins((who, done) => ({
        events: done === 0 ? call(`w${who}`, "write", { path: "new.md", content: `from ${who}\n` }) : textReply("done"),
      })),
      "--mode",
      "parallel",
    );
    const results = (["A", "B"] as const).map((who) => ({ who, ...resultOf(h, `w${who}`) }));
    const landed = results.filter((r) => !r.isError);
    expect(landed).toHaveLength(1);
    expect(results.find((r) => r.isError)!.text).toContain("you have not read it");
    expect(readFileSync(join(sb.cwd, "new.md"), "utf8")).toBe(`from ${landed[0]!.who}\n`);
  });
});
