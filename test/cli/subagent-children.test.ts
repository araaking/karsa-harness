// What a sub-agent inherits from its session (redaction, limits, stream rules, user hooks) and what
// it must not get (F1-10, F2-04, F2-05).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { replaySession } from "../../src/core";
import type { LlmRequest } from "../../src/llm/types";
import { hangForever, textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import { expectMode } from "../support/platform";
import {
  fakeMemory,
  KEY_VALUE,
  makeHarness,
  makeSandbox,
  sessionFolder,
  waitFor,
  writeTestConfig,
  type Sandbox,
} from "./helpers";
import {
  call,
  errorOf,
  isChild,
  openHost,
  resultOf,
  routed,
  script,
  taskOf,
  transcripts,
  turnsSoFar,
} from "./subagent-support";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const run = (h: ReturnType<typeof makeHarness>, ...extra: string[]) => runCli(["run", "-p", "go", "--allow-all", ...extra], h.deps);
const childRequests = (h: ReturnType<typeof makeHarness>): LlmRequest[] => h.llm.requests.filter(isChild);
const toolNames = (req: LlmRequest) => req.tools.map((t) => t.name);

describe("a child is redacted like its parent", () => {
  test("its requests and its transcript never hold a registered secret", async () => {
    writeFileSync(join(sb.cwd, "cfg.txt"), `key=${KEY_VALUE}\n`);
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "read cfg.txt" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "read", { path: "cfg.txt" }) : textReply("child done"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(childRequests(h)).toHaveLength(2);
    expect(JSON.stringify(h.llm.requests)).not.toContain(KEY_VALUE);
    const [t] = transcripts(sb);
    expect(t!.text).toContain("[REDACTED:FAKE_API_KEY]");
    expect(t!.text).not.toContain(KEY_VALUE);
  });

  test("the spill file of a long result holds no secret either", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "talk" })], () => textReply(`${KEY_VALUE}\n${"x".repeat(30_000)}`)),
    });
    expect(await run(h)).toBe(0);
    const path = /full=(\S+?)\]/.exec(resultOf(h, "s1"))![1]!;
    const full = readFileSync(path, "utf8");
    expect(full).toContain("[REDACTED:FAKE_API_KEY]");
    expect(full).not.toContain(KEY_VALUE);
  });
});

describe("a child has the limits of its session", () => {
  test("[limits] max_total_tokens", async () => {
    await writeTestConfig(sb, { extra: "[limits]\nmax_total_tokens = 10\n" });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "loop" })], () => call("c1", "ls", {})),
    });
    await run(h);
    expect(childRequests(h)).toHaveLength(1);
    expect(transcripts(sb)[0]!.text).toContain('"detail":"max_total_tokens"');
  });

  test("[limits] max_wall_s", async () => {
    await writeTestConfig(sb, { extra: "[limits]\nmax_wall_s = 50\n" });
    let clock = Date.UTC(2026, 11, 9, 10, 0, 0);
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "slow" })], () => {
        clock += 100_000;
        return call("c1", "ls", {});
      }),
    });
    h.deps.now = () => clock;
    await run(h);
    expect(childRequests(h)).toHaveLength(1);
    expect(transcripts(sb)[0]!.text).toContain('"detail":"max_wall"');
  });

  test("[limits] repetition_guard stops a child that repeats itself, and says why", async () => {
    await writeTestConfig(sb, { extra: '[limits]\nrepetition_guard = "abort"\n' });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "repeat" })], () => textReply("again and again\n".repeat(40))),
    });
    await run(h);
    expect(errorOf(h, "s1")).toBe(true);
    expect(resultOf(h, "s1")).toContain("degenerate repetition");
  });

  test("project stream rules interrupt a child too", async () => {
    mkdirSync(join(sb.cwd, ".agents", "rules"), { recursive: true });
    writeFileSync(
      join(sb.cwd, ".agents", "rules", "no-word.md"),
      "---\nstream: FORBIDDEN_WORD\nscope: text\ninterrupt: true\n---\nDo not say that word.\n",
    );
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "speak" })], (req) =>
        JSON.stringify(req.messages).includes("[project rule") ? textReply("clean answer") : textReply("FORBIDDEN_WORD"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(childRequests(h)).toHaveLength(2);
    expect(resultOf(h, "s1")).toContain("clean answer");
  });
});

describe("a child runs the user's post_tool hooks", () => {
  test("the hook's output is on the child's own tool result", async () => {
    await writeTestConfig(sb, {
      extra: '[[hooks]]\nevent = "post_tool"\nmatch = "ls"\ncommand = ["sh", "-c", "echo HOOKMARK"]\n',
    });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "list" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "ls", {}) : textReply("ok"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "c1")).toContain("HOOKMARK");
  });
});

describe("a child cannot start background jobs", () => {
  test("its bash offers no background and refuses it; it has no job tool", async () => {
    await writeTestConfig(sb, { extra: "[bash]\nbackground = true\n" });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "serve" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "bash", { command: "echo started", background: true }) : textReply("ok"),
      ),
    });
    expect(await run(h)).toBe(0);
    const child = childRequests(h)[0]!;
    expect(toolNames(child)).not.toContain("job");
    const bash = child.tools.find((t) => t.name === "bash")!.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(bash.properties)).toEqual(["command", "timeout_s"]);
    expect(errorOf(h, "c1")).toBe(true);
    expect(resultOf(h, "c1")).toContain("cannot start background jobs");
    // The parent keeps both.
    expect(toolNames(h.llm.requests[0]!)).toContain("job");
  });

  test("a command that times out is killed, not promoted to a job", async () => {
    await writeTestConfig(sb, { extra: "[bash]\npromote_on_timeout = true\n" });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "wait" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "bash", { command: "sleep 20", timeout_s: 1 }) : textReply("ok"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "c1")).toContain("[killed after 1s timeout]");
  }, 20_000);
});

describe("child tool isolation (F1-10)", () => {
  test("a general child gets no delegation, question, skill-writing or memory-writing tool", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: '[subagent]\ndeny_tools = ["glob"]\n' });
    const h = makeHarness(sb, {
      memory: fakeMemory(),
      turns: script([call("s1", "subagent", { prompt: "look" })], () => textReply("ok")),
    });
    const { host } = await openHost(h, { askUser: async () => ({ kind: "cancelled" }) }, { allowAll: true });
    await host.prompt("go");
    await host.close();
    expect(toolNames(h.llm.requests[0]!)).toEqual(expect.arrayContaining(["ask_user", "fake_note", "skill_manage", "subagent", "glob"]));
    const child = toolNames(childRequests(h)[0]!);
    for (const denied of ["subagent", "subagent_status", "ask_user", "skill_manage", "fake_note", "fake_forget", "job", "glob"]) {
      expect(child).not.toContain(denied);
    }
    expect(child).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "todo", "skill_view"]));
  });

  test("an explore child only reads, and a forbidden call is an unknown tool", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "look", kind: "explore" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "write", { path: "x.txt", content: "x" }) : textReply("ok"),
      ),
    });
    expect(await run(h)).toBe(0);
    const child = toolNames(childRequests(h)[0]!);
    for (const denied of ["write", "edit", "bash", "apply_patch", "subagent"]) expect(child).not.toContain(denied);
    expect(child).toEqual(expect.arrayContaining(["read", "grep", "glob", "ls"]));
    expect(resultOf(h, "c1")).toContain("Unknown tool: write");
    expect(existsSync(join(sb.cwd, "x.txt"))).toBe(false);
  });

  test("a long result is cut to 24000 characters and spilled; a short one is whole", async () => {
    const long = `HEAD-${"y".repeat(40_000)}-TAIL`;
    const h = makeHarness(sb, {
      turns: script(
        [call("s1", "subagent", { prompt: "long" }), call("s2", "subagent", { prompt: "short" })],
        (req) => textReply(taskOf(req) === "long" ? long : "a short answer"),
      ),
    });
    expect(await run(h)).toBe(0);
    const cut = resultOf(h, "s1");
    expect(cut.length).toBeLessThan(25_000);
    expect(cut).toContain("HEAD-");
    expect(cut).toContain("-TAIL");
    expect(cut).toContain("characters omitted");
    expect(readFileSync(/full=(\S+?)\]/.exec(cut)![1]!, "utf8")).toBe(long);
    const short = resultOf(h, "s2");
    expect(short).toContain("\na short answer\n");
    expect(short).not.toContain("omitted");
    expect(short).not.toContain("full=");
  });
});

describe("child transcripts and resume (F2-04)", () => {
  const resumeId = (text: string) => /resume=([0-9a-f]{8})/.exec(text)![1]!;

  test("the transcript is private and replayable; resume continues it; cost counts once", async () => {
    await writeTestConfig(sb, {
      extra: '[pricing."fake-model"]\ninput = 1\noutput = 1\ncache_read = 0\ncache_write = 0\n',
    });
    let id = "";
    const h = makeHarness(sb, {
      turns: routed((req) => {
        if (isChild(req)) return textReply(turnsSoFar(req) === 0 ? "answer one" : "answer two");
        if (turnsSoFar(req) === 0) return call("s1", "subagent", { prompt: "first task ALPHA" });
        if (turnsSoFar(req) === 1) {
          id = resumeId(JSON.stringify(req.messages));
          return call("s2", "subagent", { prompt: "second task BETA", resume: id });
        }
        return textReply("done");
      }),
    });
    const { host } = await openHost(h, {}, { allowAll: true });
    await host.prompt("go");
    const [t] = transcripts(sb);
    expect(t!.id).toBe(id);
    expectMode(t!.path, 0o600);
    const parsed = replaySession(t!.text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.replay.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const resumed = childRequests(h)[1]!;
    expect(JSON.stringify(resumed.messages)).toContain("first task ALPHA");
    expect(JSON.stringify(resumed.messages)).toContain("answer one");
    // 3 parent calls and 2 child calls of 15 tokens each, every one counted once.
    expect(host.session.agent.usage.input + host.session.agent.usage.output).toBe(5 * 15);
    expect(host.session.agent.cost).toBeCloseTo((5 * 15) / 1_000_000, 12);
    await host.close();
  });

  test("an id that is unknown, or points outside the session, is refused", async () => {
    const h = makeHarness(sb, {
      turns: script(
        [
          call("s1", "subagent", { prompt: "x", resume: "deadbeef" }),
          call("s2", "subagent", { prompt: "x", resume: "../../session" }),
        ],
        () => textReply("never"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "s1")).toContain('transcript "deadbeef" not found');
    expect(resultOf(h, "s2")).toContain("Invalid sub-agent resume id");
    expect(childRequests(h)).toHaveLength(0);
  });

  test("pruning a session removes its child transcripts with it", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "soon pruned" })], () => textReply("ok")),
    });
    expect(await run(h)).toBe(0);
    const [t] = transcripts(sb);
    const later = makeHarness(sb);
    later.deps.now = () => Date.UTC(2030, 0, 1);
    expect(await runCli(["sessions", "prune", "--older-than", "1d"], later.deps)).toBe(0);
    expect(existsSync(t!.path)).toBe(false);
  });

  test("trajectory export includes the child transcripts", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "exported task GAMMA" })], () => textReply("child GAMMA answer")),
    });
    expect(await run(h)).toBe(0);
    const share = makeHarness(sb);
    expect(await runCli(["trajectory", "export", sessionFolder(sb)], share.deps)).toBe(0);
    const lines = share.out.text().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("exported task GAMMA");
    const doc = makeHarness(sb);
    expect(await runCli(["trajectory", "export", sessionFolder(sb), "--format", "messages"], doc.deps)).toBe(0);
    const parsed = JSON.parse(doc.out.text()) as { subagents: { id: string; messages: unknown[] }[] };
    expect(parsed.subagents.map((s) => s.id)).toEqual([transcripts(sb)[0]!.id]);
    expect(parsed.subagents[0]!.messages).toHaveLength(2);
  });
});

describe("batch and background children (F2-05)", () => {
  test("a stuck child is stopped by the watchdog", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nstall_idle_s = 0.1\n" });
    const h = makeHarness(sb, {
      turns: routed((req, signal) => {
        if (isChild(req)) return (hangForever() as (r: LlmRequest, s: AbortSignal) => AsyncIterable<never>)(req, signal);
        return turnsSoFar(req) === 0 ? call("s1", "subagent", { prompt: "hang" }) : textReply("done");
      }),
    });
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "s1")).toContain("stopped by watchdog");
    expect(errorOf(h, "s1")).toBe(true);
  }, 10_000);

  test("the watchdog waits while a permission question is open", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nstall_idle_s = 0.1\nstall_tool_s = 0.1\ntimeout_s = 0.2\n" });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "write" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "write", { path: "slow.txt", content: "x" }) : textReply("written"),
      ),
    });
    const { host } = await openHost(h, {
      ask: async (req) => {
        await new Promise((r) => setTimeout(r, 400));
        return { outcome: "selected", optionId: req.options[0]!.id };
      },
    });
    await host.prompt("go");
    await host.close();
    expect(resultOf(h, "s1")).not.toContain("watchdog");
    expect(existsSync(join(sb.cwd, "slow.txt"))).toBe(true);
  }, 10_000);

  test("batch children ask one question at a time", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nbatch = true\n" });
    const h = makeHarness(sb, {
      turns: script(
        [
          call("s1", "subagent", {
            tasks: [
              { id: "a", prompt: "write a" },
              { id: "b", prompt: "write b" },
              { id: "c", prompt: "write c" },
            ],
          }),
        ],
        (req) => {
          const n = taskOf(req).slice(-1);
          return turnsSoFar(req) === 0 ? call(`w-${n}`, "write", { path: `${n}.txt`, content: n }) : textReply(`wrote ${n}`);
        },
      ),
    });
    let open = 0;
    let most = 0;
    let asked = 0;
    const { host } = await openHost(h, {
      ask: async (req) => {
        if (req.tool === "write") asked++;
        most = Math.max(most, ++open);
        await new Promise((r) => setTimeout(r, 20));
        open--;
        return { outcome: "selected", optionId: req.options[0]!.id };
      },
    });
    await host.prompt("go");
    await host.close();
    expect(asked).toBe(3);
    expect(most).toBe(1);
  });

  test("cancelling the parent stops foreground and background children", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nbatch = true\nbackground = true\n" });
    const aborted: string[] = [];
    let waiting = 0;
    const h = makeHarness(sb, {
      turns: routed((req, signal) => {
        if (!isChild(req) && turnsSoFar(req) === 0) return call("s1", "subagent", { prompt: "bg", background: true });
        if (!isChild(req) && turnsSoFar(req) === 1) {
          return call("s2", "subagent", { tasks: [{ id: "f", prompt: "fg" }] });
        }
        waiting++;
        signal.addEventListener("abort", () => aborted.push(taskOf(req)), { once: true });
        return (waitUntilAborted() as (r: LlmRequest, s: AbortSignal) => AsyncIterable<never>)(req, signal);
      }),
    });
    const { host } = await openHost(h, {}, { allowAll: true });
    const done = host.prompt("go");
    await waitFor(() => waiting === 2, "both children running");
    host.session.agent.abort();
    expect((await done).stopReason).toBe("cancelled");
    await waitFor(() => aborted.length === 2, "both children aborted");
    expect(aborted.sort()).toEqual(["bg", "fg"]);
    await host.close();
    expect(h.llm.calls).toBe(4);
  }, 10_000);

  test.skipIf(process.platform === "win32")("cancelling the parent leaves no child process behind", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "sleep" })], () =>
        call("c1", "bash", { command: "echo $$ > pid; sleep 30" }),
      ),
    });
    const { host } = await openHost(h, {}, { allowAll: true });
    const done = host.prompt("go");
    const pidFile = join(sb.cwd, "pid");
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the child's shell");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    host.session.agent.abort();
    await done;
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "the shell to die");
    await host.close();
  }, 15_000);

  test("background wake-ups are bounded and the log replays exactly", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nbatch = true\nbackground = true\nmax_wakes = 1\n" });
    const h = makeHarness(sb, {
      turns: script(
        [call("s1", "subagent", { tasks: [{ id: "a", prompt: "one" }, { id: "b", prompt: "two" }], background: true })],
        () => textReply("child answer"),
      ),
    });
    const { host } = await openHost(h, {}, { allowAll: true });
    await host.prompt("go");
    const mailbox = () =>
      host.session.agent.messages.filter((m) => JSON.stringify(m.content).includes("[subagent mailbox]")).length;
    await waitFor(() => mailbox() >= 1 && !host.session.agent.running, "the wake-up turn");
    await new Promise((r) => setTimeout(r, 50));
    expect(mailbox()).toBe(1);
    const messages = structuredClone([...host.session.agent.messages]);
    await host.close();
    const parsed = replaySession(readFileSync(join(sessionFolder(sb), "session.jsonl"), "utf8"));
    expect(parsed.ok && parsed.replay.messages).toEqual(messages);
  });

  test("the cost cap covers parent and children together", async () => {
    // 1 USD per token: the parent's first call costs 15, the cap is 30.
    await writeTestConfig(sb, {
      extra: '[pricing."fake-model"]\ninput = 1000000\noutput = 1000000\ncache_read = 0\ncache_write = 0\n[limits]\nmax_cost_usd = 30\n',
    });
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "loop" })], () => toolCallTurn([{ id: "c1", name: "ls", args: {} }])),
    });
    await run(h);
    expect(childRequests(h)).toHaveLength(1);
    expect(h.llm.calls).toBe(2);
  });
});
