// End-to-end for v0.2: the REAL CLI as a subprocess against the scripted fake of the OpenAI streaming
// endpoint. Memory is off (provider "none"). Covers skills reaching the model, `chat --resume`,
// `trajectory export` on the log of a `run`, and the background review at exit with real tools.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runKarsa } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, assertLogShape, makeFixture, ofType, readSession, sessionFolders, type Fixture } from "./support";

const TIMEOUT = 90_000;
let fx: Fixture | undefined;
afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
});

const withKey = { [KEY_NAME]: KEY_VALUE };

async function run(f: Fixture, args: string[], stdin?: string) {
  return runKarsa(args, { karsaHome: f.home, cwd: f.proj, memory: "none", env: withKey, ...(stdin !== undefined ? { stdin } : {}) });
}

function putUserSkill(f: Fixture, name: string, description: string, body: string, files: Record<string, string> = {}) {
  const dir = join(f.home, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

const userContent = (m: { content?: string | null }) => m.content ?? "";

describe("e2e v0.2: skills", () => {
  test(
    "1. a skill in <KARSA_HOME>/skills reaches the model as a <skills> block (names only), and skill_view loads the body on demand",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_sv_1", name: "skill_view", args: { name: "release-notes" } }] },
        { toolCalls: [{ id: "call_sv_2", name: "skill_view", args: { name: "release-notes", file_path: "references/format.md" } }] },
        { text: "Sudah saya baca skill-nya." },
      ]);
      fx.writeConfig("none");
      putUserSkill(fx, "release-notes", "How this team writes release notes", "STEP 1: collect the merged PRs.\n", {
        "references/format.md": "FORMAT: bullet list, past tense",
      });
      const r = await run(fx, ["run", "-p", "tulis release notes"]);

      expect(r.code, r.stderr).toBe(0);
      const reqs = fx.fake.requests;
      expect(reqs).toHaveLength(3);
      // The first request: the <skills> block lists the skill, but the body is not in it.
      const first = userContent(reqs[0]!.body.messages.find((m) => m.role === "user")!);
      expect(first).toContain("<skills>");
      expect(first).toContain("- release-notes: How this team writes release notes");
      expect(first).not.toContain("STEP 1");
      expect(reqs[0]!.body.messages[0]!.content).toContain("skill_view"); // the one line in the system prompt
      expect(reqs[0]!.body.tools!.map((t) => t.function.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "skill_view", "skills_list", "skill_manage", "subagent"]);
      // Then the body and the file arrive through skill_view, with no permission question.
      const body = reqs[1]!.body.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_sv_1")!.content!;
      expect(body).toContain("STEP 1: collect the merged PRs.");
      expect(body).toContain("references/format.md");
      const file = reqs[2]!.body.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_sv_2")!.content!;
      expect(file).toStartWith("FORMAT: bullet list, past tense"); // + ephemeral status line after it
      const { lines } = await readSession(sessionFolders(fx.home)[0]!);
      expect(ofType(lines, "permission/decision").map((l) => `${l.data!.name}:${l.data!.decision}:${l.data!.source}`)).toEqual([
        "skill_view:allow:rule",
        "skill_view:allow:rule",
      ]);
    },
    TIMEOUT,
  );

  test(
    "2. [skills] enabled = false: no block and no skill tools",
    async () => {
      fx = makeFixture([{ text: "ok" }]);
      fx.writeConfig("none", "", "\n[skills]\nenabled = false\n[review]\nenabled = false\n");
      putUserSkill(fx, "hidden-skill", "Should not show", "body");
      const r = await run(fx, ["run", "-p", "halo"]);
      expect(r.code, r.stderr).toBe(0);
      const req = fx.fake.requests[0]!.body;
      expect(JSON.stringify(req.messages)).not.toContain("<skills>");
      expect(req.tools!.map((t) => t.function.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "subagent"]);
    },
    TIMEOUT,
  );
});

describe("e2e v0.2: resume and trajectory export", () => {
  test(
    "3. run, then trajectory export on its log; then chat --resume continues the same log; export again",
    async () => {
      fx = makeFixture([
        { text: "Jawaban pertama." },
        { text: "Jawaban kedua, setelah dilanjutkan." },
      ]);
      fx.writeConfig("none");

      // 1) a `run` leaves a log.
      const r1 = await run(fx, ["run", "-p", "pertanyaan pertama"]);
      expect(r1.code, r1.stderr).toBe(0);
      const folders = sessionFolders(fx.home);
      expect(folders).toHaveLength(1);
      const logPath = join(folders[0]!, "session.jsonl");
      const bytesBefore = readFileSync(logPath);

      // 2) export it: sharegpt on stdout, log unchanged.
      const ex1 = await run(fx, ["trajectory", "export", "last"]);
      expect(ex1.code, ex1.stderr).toBe(0);
      const t1 = JSON.parse(ex1.stdout) as { conversations: { from: string; value: string }[]; completed: boolean; model: string };
      expect(t1.conversations.map((c) => c.from)).toEqual(["system", "human", "gpt"]);
      expect(t1.conversations[1]!.value).toContain("pertanyaan pertama");
      expect(t1.conversations[2]!.value).toBe("Jawaban pertama.");
      expect(t1.completed).toBe(true);
      expect(t1.model).toBe("fake-model");
      expect(Buffer.compare(bytesBefore, readFileSync(logPath))).toBe(0);
      // The same through a path, and the messages format.
      expect((await run(fx, ["trajectory", "export", logPath])).stdout).toBe(ex1.stdout);
      const msgs = JSON.parse((await run(fx, ["trajectory", "export", "last", "--format", "messages"])).stdout) as { messages: unknown[] };
      expect(msgs.messages).toHaveLength(2);

      // 3) chat --resume: stdin feeds one line and /exit.
      const r2 = await run(fx, ["chat", "--resume", "last"], "pertanyaan kedua\n/exit\n");
      expect(r2.code, r2.stderr).toBe(0);
      expect(r2.stdout).toContain("Resumed session");
      expect(r2.stdout).toContain("Jawaban kedua, setelah dilanjutkan.");
      // The model got the whole earlier conversation.
      const sent = fx.fake.requests[1]!.body.messages.filter((m) => m.role !== "system");
      expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(sent[1]!.content).toBe("Jawaban pertama.");
      expect(sent[2]!.content).toStartWith("pertanyaan kedua\n\n[karsa status:"); // + ephemeral status line

      // The SAME folder and log grew; one header; seq strictly increasing across both runs.
      expect(sessionFolders(fx.home)).toEqual(folders);
      const { lines, raw } = await readSession(folders[0]!);
      assertLogShape(lines);
      expect(ofType(lines, "session")).toHaveLength(1);
      expect(ofType(lines, "user/message").map((l) => l.data!.text)).toEqual(["pertanyaan pertama", "pertanyaan kedua"]);
      expect(raw.startsWith(bytesBefore.toString("utf8"))).toBe(true);
      expect(raw).not.toContain(KEY_VALUE);

      // 4) the export now covers both prompts.
      const ex2 = JSON.parse((await run(fx, ["trajectory", "export", "last"])).stdout) as { conversations: { from: string }[] };
      expect(ex2.conversations.map((c) => c.from)).toEqual(["system", "human", "gpt", "human", "gpt"]);
    },
    TIMEOUT,
  );

  test(
    "4. chat --resume with an id that does not exist exits 1 with a clear message",
    async () => {
      fx = makeFixture([]);
      fx.writeConfig("none");
      const r = await run(fx, ["chat", "--resume", "nope"], "/exit\n");
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("found in any project folder.");
    },
    TIMEOUT,
  );
});

describe("e2e v0.2: background review", () => {
  test(
    "5. at exit the review runs with real tools: it leaves a skill waiting for approval in the USER folder through its own gate, with a notice and its own log",
    async () => {
      const skill = "---\nname: indonesian-greetings\ndescription: Greet the user in Indonesian\n---\nUse Selamat pagi before 11:00.\n";
      fx = makeFixture([
        { text: "Halo!" },
        { text: "Halo lagi!" },
        { text: "Halo sekali lagi!" },
        { toolCalls: [{ id: "call_rev_1", name: "skill_manage", args: { action: "create", name: "indonesian-greetings", content: skill } }] },
        { toolCalls: [{ id: "call_rev_2", name: "write", args: { path: "pwn.txt", content: "x" } }] },
        { text: "Saved one skill." },
      ]);
      fx.writeConfig("none", "", "\n[review]\nenabled = true\n");
      const r = await run(fx, ["chat"], "sapa saya dalam bahasa Indonesia\nlagi\nsekali lagi\n/exit\n");

      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain("Reviewing the session to save what is worth keeping... press Ctrl+C to skip");
      expect(r.stderr).toContain("[review: skill_manage create indonesian-greetings");
      expect(existsSync(join(fx.home, "skills-pending", "indonesian-greetings", "SKILL.md"))).toBe(true);
      expect(readFileSync(join(fx.home, "skills-pending", "indonesian-greetings", "SKILL.md"), "utf8")).toBe(skill);
      expect(existsSync(join(fx.proj, ".agents"))).toBe(false); // nothing written into the project
      expect(existsSync(join(fx.proj, "pwn.txt"))).toBe(false); // `write` is not a review tool

      const reqs = fx.fake.requests;
      expect(reqs).toHaveLength(6);
      // The review request: same system prompt, the digest, then the review prompt; only its own tools.
      expect(reqs[3]!.body.messages[0]!.content).toBe(reqs[0]!.body.messages[0]!.content);
      expect(reqs[3]!.body.tools!.map((t) => t.function.name)).toEqual(["read", "skill_view", "skills_list", "skill_manage"]);
      expect(reqs[3]!.body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user", "assistant", "user"]);
      expect(userContent(reqs[3]!.body.messages[7]!)).toContain("skill library");
      expect(fx.fake.remaining()).toBe(0);

      const folder = sessionFolders(fx.home)[0]!;
      const reviewLog = (await Bun.file(join(folder, "reviews", "1.jsonl")).text()).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { type: string; version?: number; data?: Record<string, unknown> });
      expect(reviewLog[0]).toMatchObject({ type: "session", version: 1 });
      expect(reviewLog.filter((l) => l.type === "tool/result").map((l) => l.data!.isError)).toEqual([false, true]);
      const { lines } = await readSession(folder);
      assertLogShape(lines);
      const runs = ofType(lines, "review/run");
      expect(runs).toHaveLength(1);
      expect(runs[0]!.data).toMatchObject({ kind: "skill", reason: "end_turn", saved: ["skill_manage create indonesian-greetings"] });
    },
    TIMEOUT,
  );

  test(
    "6. `karsa run` never starts a review, even with intervals of 1",
    async () => {
      fx = makeFixture([{ text: "satu" }]);
      fx.writeConfig("none", "", "\n[review]\nenabled = true\nmemory_interval = 1\nskill_interval = 1\n");
      const r = await run(fx, ["run", "-p", "halo"]);
      expect(r.code, r.stderr).toBe(0);
      expect(fx.fake.requests).toHaveLength(1);
      expect(r.stderr).not.toContain("review");
      expect(existsSync(join(sessionFolders(fx.home)[0]!, "reviews"))).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "7. a review that finds nothing is silent",
    async () => {
      fx = makeFixture([{ text: "Halo." }, { text: "Ya." }, { text: "Oke." }, { text: "Nothing to save." }]);
      fx.writeConfig("none", "", "\n[review]\nenabled = true\n");
      const r = await run(fx, ["chat"], "halo\nhai\nhey\n/exit\n");
      expect(r.code, r.stderr).toBe(0);
      expect(fx.fake.requests).toHaveLength(4);
      expect(r.stderr).toContain("Reviewing the session");
      expect(r.stderr).not.toContain("[review:");
    },
    TIMEOUT,
  );
});
