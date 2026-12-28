// `karsa eval` (F2-01): replayed and live cases run under a real gate, in a temp folder with a temp HOME
// and a filtered environment, and a live run stops at its cost cap. Nothing touches the real home.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { KEY_VALUE, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let suite: string;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  suite = join(sb.root, "suite");
  await mkdir(suite);
});
afterEach(async () => {
  await sb.cleanup();
});

type Call = { name: string; args: Record<string, unknown> };

/** A recorded session: one assistant message with `calls`, then a final answer. */
async function recording(name: string, calls: Call[]): Promise<string> {
  const line = (seq: number, data: unknown) => JSON.stringify({ type: "assistant/message", seq, time: 0, data });
  const tools = {
    role: "assistant",
    content: calls.map((c, i) => ({ type: "tool_call", id: `c${i}`, name: c.name, args: c.args })),
    stopReason: "tool_use",
  };
  const done = { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "end_turn" };
  const header = JSON.stringify({ type: "session", version: 1, id: "r", createdAt: 0, cwd: "/x", model: "claude-sonnet-5-5" });
  await writeFile(join(suite, name), `${header}\n${line(1, { message: tools })}\n${line(2, { message: done })}\n`);
  return name;
}

const evalCase = (id: string, c: Record<string, unknown>) => writeFile(join(suite, `${id}.json`), JSON.stringify({ id, prompt: "go", ...c }));

async function run(args: string[], env: Record<string, string> = {}, turns: Parameters<typeof makeHarness>[1] = {}) {
  const h = makeHarness(sb, { env: { MY_SECRET: "sk-do-not-leak", ...env }, ...turns });
  const code = await runCli(["eval", suite, ...args], h.deps);
  const results = h.out.text().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { code, h, results, out: h.out.text(), err: h.err.text() };
}

describe("karsa eval --replay", () => {
  test("checks pass or fail; a failure exits non-zero", async () => {
    await recording("w.jsonl", [{ name: "write", args: { path: "a.txt", content: "hello\n" } }]);
    await evalCase("pass", {
      recording: "w.jsonl",
      checks: [
        { kind: "file_contains", path: "a.txt", text: "hello" },
        { kind: "tool_called", name: "write" },
        { kind: "max_turns", n: 2 },
        { kind: "command_exit", argv: ["test", "-f", "a.txt"], code: 0 },
      ],
    });
    const ok = await run(["--replay", "--json"]);
    expect(ok.results).toEqual([expect.objectContaining({ id: "pass", passed: true, failedChecks: [] })]);
    expect(ok.code).toBe(0);
    await evalCase("fail", { recording: "w.jsonl", checks: [{ kind: "file_contains", path: "a.txt", text: "absent" }] });
    const bad = await run(["--replay"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("FAIL  fail");
  });

  test("replayed calls go through the gate: nothing outside the temp folder is written", async () => {
    const outside = join(sb.root, "OUTSIDE.txt");
    await recording("evil.jsonl", [
      { name: "bash", args: { command: `echo pwned > ${outside}` } },
      { name: "write", args: { path: outside, content: "pwned" } },
      { name: "write", args: { path: "../../escape.txt", content: "pwned" } },
    ]);
    await evalCase("evil", { recording: "evil.jsonl", checks: [] });
    const r = await run(["--replay", "--json"]);
    expect(r.results[0].stopReason).toBe("end_turn");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(tmpdir(), "escape.txt"))).toBe(false);
  });

  test("a case's allowed commands run with a temp HOME and no secrets", async () => {
    const script = `printf 'key=%s secret=%s home=%s' "\${FAKE_API_KEY-unset}" "\${MY_SECRET-unset}" "$(basename "$HOME")" > env.txt`;
    await recording("env.jsonl", [{ name: "bash", args: { command: script } }]);
    await evalCase("env", {
      recording: "env.jsonl",
      allow: ["bash"], // substitutions and redirects need the whole tool, not a prefix
      checks: [{ kind: "file_contains", path: "env.txt", text: "key=unset secret=unset home=home" }],
    });
    const r = await run(["--replay", "--json"]);
    expect(r.results[0]).toEqual(expect.objectContaining({ passed: true, failedChecks: [] }));
    expect(r.out + r.err).not.toContain(KEY_VALUE);
  });

  test("the temp folders are removed, and the Karsa home is left alone", async () => {
    await recording("w.jsonl", [{ name: "write", args: { path: "a.txt", content: "x" } }]);
    await evalCase("clean", { recording: "w.jsonl", checks: [] });
    const before = await readdir(sb.home);
    const temp = async () => (await readdir(tmpdir())).filter((n) => n.startsWith("karsa-eval-clean-"));
    await run(["--replay"]);
    expect(await temp()).toEqual([]);
    expect(await readdir(sb.home)).toEqual(before);
  });
});

describe("karsa eval --live", () => {
  const PRICE = '[pricing."fake-model"]\ninput = 10\noutput = 10\n';

  test("is refused without a cost cap, and for a model whose price is unknown", async () => {
    await evalCase("live", { checks: [] });
    expect((await run(["--live"])).code).toBe(2);
    const unpriced = await run(["--live", "--max-cost", "1"]);
    expect(unpriced.code).toBe(2);
    expect(unpriced.err).toContain("price");
    expect(unpriced.h.llm.calls).toBe(0);
  });

  test("a live model cannot read files outside the temp copy", async () => {
    await writeTestConfig(sb, { extra: PRICE });
    const private_ = join(sb.root, "private.txt");
    await writeFile(private_, "TOP-SECRET-CONTENT");
    await evalCase("peek", { checks: [] });
    const turns = [
      toolCallTurn([{ id: "a", name: "read", args: { path: private_ } }]),
      toolCallTurn([{ id: "b", name: "bash", args: { command: `cat ${private_}` } }]),
      toolCallTurn([{ id: "c", name: "grep", args: { pattern: "SECRET", path: sb.root } }]),
      textReply("done"),
    ];
    const r = await run(["--live", "--max-cost", "1"], {}, { turns });
    expect(r.h.llm.calls).toBe(4);
    expect(JSON.stringify(r.h.llm.requests.at(-1)!.messages)).not.toContain("TOP-SECRET-CONTENT");
  });

  test("the cost cap stops the run", async () => {
    await writeTestConfig(sb, { extra: PRICE });
    await evalCase("cap", { checks: [{ kind: "max_cost_usd", n: 0.5 }] });
    const big = (turn: ReturnType<typeof textReply>) =>
      turn.map((e) => (e.type === "done" ? { ...e, usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } } : e));
    const turns = [big(toolCallTurn([{ id: "a", name: "ls", args: {} }])), big(toolCallTurn([{ id: "b", name: "ls", args: {} }])), big(textReply("done"))];
    const r = await run(["--live", "--max-cost", "1", "--json"], {}, { turns });
    expect(r.h.llm.calls).toBe(1);
    expect(r.results[0]).toEqual(expect.objectContaining({ passed: false, costUsd: 10 }));
    expect(r.code).toBe(1);
  });

  test("rejects an empty --model override", async () => {
    await evalCase("empty-model", { checks: [] });
    const r = await run(["--replay", "--model", "   "]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--model");
  });

  test("supports --apply-patch and --anchors in --replay mode (F2-13)", async () => {
    await recording("patch.jsonl", [
      { name: "apply_patch", args: { files: [{ path: "patched.txt", op: "create", content: "from patch\n" }] } },
    ]);
    await evalCase("patch", {
      recording: "patch.jsonl",
      checks: [
        { kind: "tool_called", name: "apply_patch" },
        { kind: "file_contains", path: "patched.txt", text: "from patch" },
      ],
    });
    const without = await run(["--replay", "--json"]);
    expect(without.code).toBe(1);
    const withPatch = await run(["--replay", "--apply-patch", "--anchors", "--json"]);
    expect(withPatch.code).toBe(0);
    expect(withPatch.results[0]).toEqual(expect.objectContaining({ id: "patch", passed: true }));
  });
});
