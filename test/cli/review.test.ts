import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { EXIT_REVIEW_NOTICE } from "../../src/cli/ui/notices";
import { createNotices } from "../../src/cli/ui/notices";
import {
  createReviewRun,
  formatReviewNotice,
  groupLabels,
  lastReviewIndex,
  reviewGate,
  reviewTiming,
  reviewTools,
  saveLabel,
  type ReviewKit,
} from "../../src/cli/session/review";
import type { Tool } from "../../src/core";
import { REVIEW_IDLE_MS } from "../../src/review";
import { createSkills, listPendingSkills } from "../../src/skills";
import { createReadTool } from "../../src/tools/read";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import {
  fakeMemory,
  makeHarness,
  makeSandbox,
  openStdin,
  scriptedStdin,
  sessionFolder,
  waitFor,
  writeTestConfig,
  type Sandbox,
} from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  reviewTiming.idleMs = 0;
});
afterEach(async () => {
  reviewTiming.idleMs = REVIEW_IDLE_MS;
  await sb.cleanup();
});

const names = (tools: readonly Tool[]) => tools.map((t) => t.name);

function kitFor(memoryTools: Tool[], skills = true): ReviewKit {
  const sk = createSkills({ projectRoot: join(sb.cwd, ".agents", "skills"), userRoot: join(sb.home, "skills"), onWarning: () => {} });
  return {
    llm: { stream: () => (async function* () {})() },
    model: "m",
    system: "s",
    cwd: sb.cwd,
    dir: join(sb.root, "session"),
    sessionId: "sess",
    readTool: createReadTool({ cwd: sb.cwd }),
    skillTools: skills ? sk.tools : [],
    memoryTools,
    rules: [],
    maxIterations: 8,
    costOf: () => undefined,
    now: () => 0,
    onWarning: () => {},
  };
}

describe("review tools and gate", () => {
  const mem = fakeMemory();
  const memoryTools = (): Promise<Tool[]> => mem.provider.start({ cwd: "/", sessionId: "s" }).then((s) => s.tools);

  test("the whitelist: read, skill tools, and memory tools that are not irreversible; never write, edit, bash or forget", async () => {
    const kit = kitFor(await memoryTools());
    expect(names(reviewTools(kit, "combined"))).toEqual(["read", "skill_view", "skills_list", "skill_manage", "fake_note"]);
    expect(names(reviewTools(kit, "memory"))).toEqual(["read", "skill_view", "skills_list", "skill_manage", "fake_note"]);
    expect(names(reviewTools(kit, "skill"))).toEqual(["read", "skill_view", "skills_list", "skill_manage"]);
    for (const kind of ["memory", "skill", "combined"] as const) {
      const n = names(reviewTools(kit, kind));
      for (const banned of ["write", "edit", "bash", "fake_forget"]) expect(n).not.toContain(banned);
    }
  });

  test("with skills off there are no skill tools; with no memory tools there are no memory tools", async () => {
    expect(names(reviewTools(kitFor(await memoryTools(), false), "combined"))).toEqual(["read", "fake_note"]);
    expect(names(reviewTools(kitFor([]), "combined"))).toEqual(["read", "skill_view", "skills_list", "skill_manage"]);
    expect(names(reviewTools(kitFor([], false), "combined"))).toEqual(["read"]);
  });

  test("the gate: skill_manage and skill_view and memory writes pass; read inside cwd passes; everything else is denied without asking", async () => {
    const kit = kitFor(await memoryTools());
    const tools = reviewTools(kit, "combined");
    const gate = reviewGate(kit, tools);
    const signal = new AbortController().signal;
    const decide = (name: string, args: unknown, describe: { action: string; resource: string; summary: string }) =>
      gate({ id: "1", name, args, describe }, signal);

    expect(await decide("skill_manage", { action: "create", name: "x" }, { action: "skill_manage", resource: "x", summary: "s" })).toMatchObject({ decision: "allow" });
    expect(await decide("skill_view", { name: "x" }, { action: "skill_view", resource: "x", summary: "s" })).toMatchObject({ decision: "allow" });
    expect(await decide("fake_note", {}, { action: "fake_note", resource: "fake_note", summary: "s" })).toMatchObject({ decision: "allow" });
    expect(await decide("read", { path: "a.txt" }, { action: "read", resource: join(sb.cwd, "a.txt"), summary: "s" })).toMatchObject({ decision: "allow" });

    // read outside the working directory would ask; unattended, that is a denial.
    const outside = await decide("read", { path: "/etc/hosts" }, { action: "read", resource: join(sb.root, "elsewhere", "x"), summary: "s" });
    expect(outside).toMatchObject({ decision: "deny", source: "unattended" });
    // read of a secret file inside cwd also asks -> denied.
    const secret = await decide("read", {}, { action: "read", resource: join(sb.cwd, ".env"), summary: "s" });
    expect(secret).toMatchObject({ decision: "deny" });
    // A tool that is not in the whitelist at all is not allowed either (and never reachable: the agent has no such tool).
    expect(await decide("write", {}, { action: "write", resource: join(sb.cwd, "a"), summary: "s" })).toMatchObject({ decision: "deny", source: "unattended" });
    expect(await decide("bash", {}, { action: "bash", resource: "rm -rf x", summary: "s" })).toMatchObject({ decision: "deny" });
    // The irreversible memory tool, were it present, is not allowed by default.
    const forget = (await memoryTools()).find((t) => t.name === "fake_forget")!;
    const gate2 = reviewGate({ ...kit, memoryTools: [forget] }, [forget]);
    expect(await gate2({ id: "2", name: "fake_forget", args: {}, describe: { action: "fake_forget", resource: "", summary: "s" } }, signal)).toMatchObject({ decision: "deny" });
  });

  test("BUG-05: the unattended gate denies skill_manage import_url in every review kind; create and patch still pass", async () => {
    const kit = kitFor(await memoryTools());
    const signal = new AbortController().signal;
    const describe = { action: "skill_manage", resource: "x", summary: "s" };
    for (const kind of ["combined", "memory", "skill", "curate"] as const) {
      const gate = reviewGate(kit, reviewTools(kit, kind), kind);
      const imp = await gate({ id: "1", name: "skill_manage", args: { action: "import_url", url: "https://example.com/SKILL.md" }, describe }, signal);
      expect(imp).toMatchObject({ decision: "deny", source: "unattended" });
      expect((imp as { reason: string }).reason).toContain("import_url");
      expect(await gate({ id: "2", name: "skill_manage", args: { action: "create", name: "x" }, describe }, signal)).toMatchObject({ decision: "allow" });
      expect(await gate({ id: "3", name: "skill_manage", args: { action: "patch", name: "x" }, describe }, signal)).toMatchObject({ decision: "allow" });
    }
  });

  test("deny rules of the config still apply to a review", async () => {
    const kit = { ...kitFor(await memoryTools()), rules: [{ action: "skill_manage", resource: "*", effect: "deny" as const }] };
    const gate = reviewGate(kit, reviewTools(kit, "skill"));
    const d = await gate({ id: "1", name: "skill_manage", args: {}, describe: { action: "skill_manage", resource: "x", summary: "s" } }, new AbortController().signal);
    expect(d).toMatchObject({ decision: "deny", source: "rule" });
  });
});

describe("unattended review writes", () => {
  test("memory writes are marked with their source and capped at 3 per review", async () => {
    const mem = fakeMemory();
    const kit = kitFor((await mem.provider.start({ cwd: "/", sessionId: "s" })).tools, false);
    let n = 0;
    kit.llm = {
      async *stream() {
        const calls = n++ === 0 ? [1, 2, 3, 4, 5].map((i) => ({ id: `n${i}`, name: "fake_note", args: { text: `fact ${i}` } })) : [];
        yield* calls.length > 0 ? toolCallTurn(calls) : textReply("Saved.");
      },
    } as never;
    const run = createReviewRun(kit, { kind: "memory", index: 1, history: [] });
    await run.agent.prompt("review");
    expect(mem.calls.noteArgs).toEqual([1, 2, 3].map((i) => ({ text: `[src:review] fact ${i}` })));
  });
});

describe("review skill writes", () => {
  test("pending by default; in force at once with review.auto_accept_skills", async () => {
    for (const autoAcceptSkills of [false, true]) {
      const name = `made-${autoAcceptSkills}`;
      const content = `---\nname: ${name}\ndescription: d\n---\nSteps.\n`;
      const kit = kitFor([]);
      let n = 0;
      kit.llm = {
        async *stream() {
          yield* n++ === 0 ? toolCallTurn([{ id: "s1", name: "skill_manage", args: { action: "create", name, content } }]) : textReply("Saved.");
        },
      } as never;
      await createReviewRun(kit, { kind: "skill", index: 1, history: [] }, { autoAcceptSkills }).agent.prompt("review");
      expect(await Bun.file(join(sb.home, "skills", name, "SKILL.md")).exists()).toBe(autoAcceptSkills);
    }
  });
});

describe("review notice", () => {
  test("groups equal labels in first-seen order", () => {
    expect(groupLabels(["a", "b", "a", "c", "a"])).toBe("a x3, b, c");
    expect(groupLabels([])).toBe("");
  });

  test("a review that saved something gives one line, with the cost when it is known and above zero", () => {
    const base = { kind: "combined" as const, reason: "end_turn" as const, toolCalls: [], costUsd: undefined };
    expect(formatReviewNotice({ ...base, saved: ["memory_x", "memory_x", "skill_manage create foo"], costUsd: 0.00312 })).toBe(
      "[review: memory_x x2, skill_manage create foo (pending, accept with: karsa skills accept foo) | $0.0031]",
    );
    expect(formatReviewNotice({ ...base, saved: ["skill_manage create a", "skill_manage patch b"] })).toBe(
      "[review: skill_manage create a, skill_manage patch b (pending, see: karsa skills pending)]",
    );
    expect(formatReviewNotice({ ...base, saved: ["skill_manage create a"] }, true)).toBe("[review: skill_manage create a]");
    expect(formatReviewNotice({ ...base, saved: ["a"] })).toBe("[review: a]");
    expect(formatReviewNotice({ ...base, saved: ["a"], costUsd: 0 })).toBe("[review: a]");
  });

  test("nothing saved is silent; a failure is one line; a cancelled review that saved nothing is silent", () => {
    const base = { kind: "memory" as const, toolCalls: [], saved: [], costUsd: 0.5 };
    expect(formatReviewNotice({ ...base, reason: "end_turn" })).toBeUndefined();
    expect(formatReviewNotice({ ...base, reason: "cancelled" })).toBeUndefined();
    expect(formatReviewNotice({ ...base, reason: "max_turn_requests" })).toBeUndefined();
    expect(formatReviewNotice({ ...base, reason: "error", error: "rate limited" })).toBe("[review failed: rate limited]");
  });

  test("saveLabel: skill_manage with action and name; memory tools that write; never reads", async () => {
    const tools = await fakeMemory().provider.start({ cwd: "/", sessionId: "s" }).then((s) => s.tools);
    expect(saveLabel(tools, "skill_manage", { action: "patch", name: "foo", old_text: "x" })).toBe("skill_manage patch foo");
    expect(saveLabel(tools, "skill_manage", null)).toBe("skill_manage");
    expect(saveLabel(tools, "fake_note", {})).toBe("fake_note");
    expect(saveLabel([{ ...tools[0]!, readOnly: true }], "fake_note", {})).toBeUndefined();
    expect(saveLabel(tools, "skill_view", { name: "x" })).toBeUndefined();
    expect(saveLabel(tools, "read", {})).toBeUndefined();
  });

  test("lastReviewIndex: the highest N.jsonl, 0 when there is no folder", async () => {
    expect(await lastReviewIndex(join(sb.root, "none"))).toBe(0);
    await Bun.write(join(sb.root, "s", "reviews", "1.jsonl"), "");
    await Bun.write(join(sb.root, "s", "reviews", "12.jsonl"), "");
    await Bun.write(join(sb.root, "s", "reviews", "notes.txt"), "");
    expect(await lastReviewIndex(join(sb.root, "s"))).toBe(12);
  });
});

describe("notices", () => {
  test("held while busy, shown in order when flushed; shown at once when idle", () => {
    let busy = true;
    const shown: string[] = [];
    const n = createNotices({ isBusy: () => busy, emit: (l) => void shown.push(l) });
    n.push("one");
    n.push("two");
    expect(shown).toEqual([]);
    expect(n.held).toBe(2);
    busy = false;
    n.flush();
    expect(shown).toEqual(["one", "two"]);
    n.push("three");
    expect(shown).toEqual(["one", "two", "three"]);
    n.flush();
    expect(shown).toHaveLength(3);
  });
});

const REVIEW_ON = (extra = "") => `[review]\nenabled = true\n${extra}`;

describe("karsa chat: background review (fake model, fake memory)", () => {
  test("a due review runs over a digest, saves through the gate, prints one notice line, logs itself, and the main log gets review/run", async () => {
    await writeTestConfig(sb, { memory: "fake", review: REVIEW_ON("memory_interval = 1\nskill_interval = 0\n") });
    const mem = fakeMemory();
    const stdin = openStdin();
    const h = makeHarness(sb, {
      memory: mem,
      stdin,
      turns: [
        textReply("Hello there."), // the main prompt
        toolCallTurn([{ id: "n1", name: "fake_note", args: { text: "user likes tests" } }]), // the review
        textReply("Saved."),
      ],
    });
    const done = runCli(["chat"], h.deps);
    stdin.write("hello\n");
    await waitFor(() => h.err.text().includes("[review:"), "the review notice");
    stdin.write("/exit\n");
    expect(await done).toBe(0);

    // The review ran as a separate model conversation, over the digest plus the review prompt.
    expect(h.llm.calls).toBe(3);
    const first = h.llm.requests[0]!;
    const review = h.llm.requests[1]!;
    expect(review.system).toBe(first.system);
    expect(review.model).toBe(first.model);
    expect(review.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const lastUser = review.messages[2]!;
    expect(lastUser.role === "user" && lastUser.content[0]!.type === "text" && lastUser.content[0]!.text).toContain("long-term memory");
    // Only the whitelisted tools.
    expect(review.tools.map((t) => t.name)).toEqual(["read", "skill_view", "skills_list", "skill_manage", "fake_note"]);
    // The memory write went through and the user saw one line on stderr.
    expect(mem.calls.noteArgs).toEqual([{ text: "[src:review] user likes tests" }]);
    expect(h.err.text()).toContain("[review: fake_note]");
    expect(h.out.text()).not.toContain("[review:");
    // The memory capture hook ran for the main prompt only (a review is never captured).
    expect(mem.calls.turnEnds).toHaveLength(1);

    // Review log: header, then entries, in reviews/1.jsonl.
    const dir = sessionFolder(sb);
    const reviewLog = (await Bun.file(join(dir, "reviews", "1.jsonl")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(reviewLog[0]).toMatchObject({ type: "session", version: 1, id: "sess0001-review-1" });
    expect(reviewLog[0].system).toBe(first.system);
    expect(reviewLog.slice(1).map((e: { seq: number }) => e.seq)).toEqual(reviewLog.slice(1).map((_: unknown, i: number) => i + 1));
    expect(reviewLog.some((e: { type: string }) => e.type === "tool/call")).toBe(true);

    // Main log: one review/run entry.
    const main = (await Bun.file(join(dir, "session.jsonl")).text()).trim().split("\n").map((l) => JSON.parse(l));
    const runs = main.filter((e: { type: string }) => e.type === "review/run");
    expect(runs).toHaveLength(1);
    expect(runs[0].data).toMatchObject({ kind: "memory", reason: "end_turn", toolCalls: ["fake_note"], saved: ["fake_note"], logPath: join(dir, "reviews", "1.jsonl") });
    // No second review at exit: nothing new happened since. (The .lock is the file sink's writer guard.)
    expect((await readdir(join(dir, "reviews"))).filter((f) => f.endsWith(".jsonl"))).toEqual(["1.jsonl"]);
  });

  test("the review never sees tools it does not have: a call to write is an unknown tool, not a permission prompt", async () => {
    await writeTestConfig(sb, { memory: "fake", review: REVIEW_ON("memory_interval = 1\nskill_interval = 0\n") });
    const stdin = openStdin();
    const h = makeHarness(sb, {
      memory: fakeMemory(),
      stdin,
      turns: [
        textReply("ok"),
        toolCallTurn([{ id: "w1", name: "write", args: { path: "pwn.txt", content: "x" } }]),
        textReply("Nothing to save."),
      ],
    });
    const done = runCli(["chat"], h.deps);
    stdin.write("hi\n");
    await waitFor(() => h.llm.calls === 3, "the review to finish");
    await Bun.sleep(30);
    stdin.write("/exit\n");
    await done;
    expect(await Bun.file(join(sb.cwd, "pwn.txt")).exists()).toBe(false);
    expect(h.out.text()).not.toContain("Permission needed");
    expect(JSON.stringify(h.llm.requests[2]!.messages)).toContain("Unknown tool: write");
    expect(h.err.text()).not.toContain("[review:"); // nothing saved: silent
  });

  test("BUG-51: a review's read does not refresh what the chat has seen", async () => {
    await writeTestConfig(sb, { memory: "fake", review: REVIEW_ON("memory_interval = 1\nskill_interval = 0\n") });
    const notes = join(sb.cwd, "notes.md");
    await writeFile(notes, "v1\n");
    const stdin = openStdin();
    const h = makeHarness(sb, {
      memory: fakeMemory(),
      stdin,
      turns: [
        toolCallTurn([{ id: "p1", name: "read", args: { path: "notes.md" } }]),
        textReply("read it"),
        // The review: the user edits the file first, then the reviewer reads the new text.
        () =>
          (async function* () {
            await writeFile(notes, "user edit\n");
            yield* toolCallTurn([{ id: "v1", name: "read", args: { path: "notes.md" } }]);
          })(),
        textReply("Nothing to save."),
        toolCallTurn([{ id: "p2", name: "write", args: { path: "notes.md", content: "chat text\n" } }]),
        textReply("done"),
        textReply("Nothing to save."),
        textReply("Nothing to save."),
      ],
    });
    const done = runCli(["chat"], h.deps);
    stdin.write("read notes.md\n");
    await waitFor(() => h.llm.calls === 4, "the review to finish");
    await Bun.sleep(30);
    stdin.write("overwrite it\n");
    await waitFor(() => h.out.text().includes("Permission needed"), "the permission question");
    stdin.write("y\n");
    await waitFor(() => h.llm.calls >= 6, "the answer to the write");
    stdin.write("/exit\n");
    expect(await done).toBe(0);
    expect(JSON.stringify(h.llm.requests[3]!.messages)).toContain("user edit");
    expect(JSON.stringify(h.llm.requests[5]!.messages)).toContain("changed on disk since you last read it");
    expect(await readFile(notes, "utf8")).toBe("user edit\n");
  });

  test("at exit, one final review runs (and waits), with the notice on stderr", async () => {
    await writeTestConfig(sb, { review: REVIEW_ON() });
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["hello", "again", "more", "/exit"]),
      // Closing waits 2 s for the snapshots of the prompts. On Windows they take longer, and a git still running
      // then keeps the project folder from being deleted.
      env: { KARSA_NO_CHECKPOINTS: "1" },
      turns: [
        textReply("Hi."),
        textReply("Hi."),
        textReply("Hi."),
        toolCallTurn([{ id: "s1", name: "skill_manage", args: { action: "create", name: "greet-user", content: "---\nname: greet-user\ndescription: How to greet\n---\nSay hi.\n" } }]),
        textReply("Done."),
      ],
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.err.text()).toContain(EXIT_REVIEW_NOTICE);
    expect(h.err.text()).toContain("[review: skill_manage create greet-user (pending, accept with: karsa skills accept greet-user)]");
    // The review's skill_manage was allowed by its gate without asking, but the skill only waits for the user.
    expect(await Bun.file(join(sb.home, "skills", "greet-user", "SKILL.md")).exists()).toBe(false);
    expect((await listPendingSkills(join(sb.home, "skills"))).map((p) => p.name)).toEqual(["greet-user"]);
    expect(h.out.text()).not.toContain("Permission needed");
    expect(await Bun.file(join(sb.cwd, ".agents")).exists()).toBe(false);
    // memory none: only a skill review.
    expect(JSON.stringify(h.llm.requests[3]!.messages)).toContain("skill library");
    expect(h.llm.requests[3]!.tools.map((t) => t.name)).toEqual(["read", "skill_view", "skills_list", "skill_manage"]);
  });

  test("the exit review is skipped when there was no end_turn prompt, when on_exit is false, and when the reviewer is off", async () => {
    // No prompt at all.
    await writeTestConfig(sb, { review: REVIEW_ON() });
    const none = makeHarness(sb, { stdin: scriptedStdin(["/exit"]), turns: [] });
    await runCli(["chat"], none.deps);
    expect(none.llm.calls).toBe(0);
    expect(none.err.text()).not.toContain(EXIT_REVIEW_NOTICE);

    await writeTestConfig(sb, { review: REVIEW_ON("on_exit = false\n") });
    const noExit = makeHarness(sb, { stdin: scriptedStdin(["hi", "/exit"]), turns: [textReply("a")] });
    await runCli(["chat"], noExit.deps);
    expect(noExit.llm.calls).toBe(1);

    await writeTestConfig(sb, { review: "[review]\nenabled = false\n" });
    const off = makeHarness(sb, { stdin: scriptedStdin(["hi", "/exit"]), turns: [textReply("a")] });
    await runCli(["chat"], off.deps);
    expect(off.llm.calls).toBe(1);

    // Nothing to review with: no memory tools, skills off.
    await writeTestConfig(sb, { review: REVIEW_ON(), extra: "[skills]\nenabled = false\n" });
    const nothing = makeHarness(sb, { stdin: scriptedStdin(["hi", "/exit"]), turns: [textReply("a")] });
    await runCli(["chat"], nothing.deps);
    expect(nothing.llm.calls).toBe(1);
    expect(nothing.err.text()).not.toContain(EXIT_REVIEW_NOTICE);
  });

  test("Ctrl+C during the exit review skips it, and chat still exits 0", async () => {
    await writeTestConfig(sb, { review: REVIEW_ON() });
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["hello", "again", "more", "/exit"]),
      // Closing waits 2 s for the snapshots of the prompts. On Windows they take longer, and a git still running
      // then keeps the project folder from being deleted.
      env: { KARSA_NO_CHECKPOINTS: "1" },
      turns: [textReply("Hi."), textReply("Hi."), textReply("Hi."), waitUntilAborted()],
    });
    const done = runCli(["chat"], h.deps);
    await waitFor(() => h.err.text().includes(EXIT_REVIEW_NOTICE) && h.llm.calls === 4, "the exit review to start");
    h.interrupt();
    expect(await done).toBe(0);
    const main = (await Bun.file(join(sessionFolder(sb), "session.jsonl")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(main.filter((e: { type: string }) => e.type === "review/run").map((e: { data: { reason: string } }) => e.data.reason)).toEqual(["cancelled"]);
  });

  test("the exit review gives up after review.exit_timeout_s", async () => {
    // Long enough for the review to reach its model call on a slow machine.
    await writeTestConfig(sb, { review: REVIEW_ON("exit_timeout_s = 1\n") });
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["hello", "again", "more", "/exit"]),
      turns: [textReply("Hi."), textReply("Hi."), textReply("Hi."), waitUntilAborted()],
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(4);
  });

  test("a new prompt cancels a running review: the next prompt is answered, and the cancelled review is logged", async () => {
    await writeTestConfig(sb, { memory: "fake", review: REVIEW_ON("memory_interval = 1\nskill_interval = 0\non_exit = false\n") });
    const stdin = openStdin();
    const h = makeHarness(sb, {
      memory: fakeMemory(),
      stdin,
      turns: [textReply("one"), waitUntilAborted(), textReply("two")],
    });
    const done = runCli(["chat"], h.deps);
    stdin.write("first\n");
    await waitFor(() => h.llm.calls === 2, "the review to start");
    stdin.write("second\n");
    await waitFor(() => h.out.text().includes("two"), "the second answer");
    stdin.write("/exit\n");
    expect(await done).toBe(0);
    const main = (await Bun.file(join(sessionFolder(sb), "session.jsonl")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(main.filter((e: { type: string }) => e.type === "review/run").map((e: { data: { reason: string } }) => e.data.reason)).toContain("cancelled");
    // The conversation itself was not disturbed by the review.
    expect(h.llm.requests[2]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
});

describe("karsa run never reviews", () => {
  test("run with an interval that would trigger and a reviewer that could run makes exactly one model call", async () => {
    await writeTestConfig(sb, { memory: "fake", review: REVIEW_ON("memory_interval = 1\nskill_interval = 1\n") });
    const h = makeHarness(sb, { memory: fakeMemory(), turns: [textReply("done")] });
    expect(await runCli(["run", "-p", "do it"], h.deps)).toBe(0);
    await Bun.sleep(50);
    expect(h.llm.calls).toBe(1);
    expect(h.err.text()).not.toContain("review");
    expect(await Bun.file(join(sessionFolder(sb), "reviews")).exists()).toBe(false);
  });
});
