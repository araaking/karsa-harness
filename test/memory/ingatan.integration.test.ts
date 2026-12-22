import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TurnSnapshot } from "../../src/core/hooks";
import { createMemoryProvider, startMemory } from "../../src/memory";
import type { CliResult, CliRunner } from "../../src/memory/ingatan/cli-runner";
import { parseBriefIdentity } from "../../src/memory/ingatan/brief";
import { captureEpisode } from "../../src/memory/ingatan/episode";
import { createIngatanProvider } from "../../src/memory/ingatan/provider";
import { INGATAN_TOOLS, typeOf } from "./fake-ingatan";
import { assertSandboxEnv, createSandbox, ingatanOnPath, type Sandbox } from "./sandbox";

/**
 * Integration tests with the REAL `ingatan`, strictly inside the sandbox from ./sandbox.ts
 * (temp INGATAN_HOME, temp project folder created by `ingatan setup --client none ...`).
 */

const available = ingatanOnPath();
if (!available) {
  console.warn("SKIPPED: ingatan integration tests, because `ingatan` is not on PATH.");
}

const LONG = 180_000;
const suite = available ? describe : describe.skip;

suite("ingatan integration (real binary, sandboxed)", () => {
  let sb: Sandbox;
  /** Results of every CLI call that went through the recording runner, for assertions. */
  const cliResults: { line: string; result: CliResult }[] = [];

  /**
   * The installed ingatan 0.2.0 does not ship the `episode capture` command that PLAN.md
   * describes (it only has Claude Code hooks). Probe once, inside the sandbox, and adapt.
   */
  let episodeSupported = false;

  beforeAll(async () => {
    sb = await createSandbox("integration");
    const probe = await sb.runner("ingatan", ["episode", "capture", "--help"], {
      cwd: sb.cwd,
      env: sb.env,
      timeoutMs: 60_000,
    });
    episodeSupported = probe.code === 0;
    if (!episodeSupported) {
      console.warn(
        "NOTE: the installed ingatan has no `episode capture` command; capture assertions run in failure-as-value mode.",
      );
    }
  }, LONG);

  afterAll(() => sb?.cleanup());

  const recordingRunner: CliRunner = async (command, args, options) => {
    const result = await sb.runner(command, args, options);
    cliResults.push({ line: `${command} ${args.join(" ")}`, result });
    return result;
  };

  function provider(overrides: Record<string, unknown> = {}) {
    return createIngatanProvider(
      { env: sb.env, ...overrides },
      { runner: recordingRunner, connect: sb.connect, cwd: sb.cwd },
    );
  }

  const snapshot = (over: Partial<TurnSnapshot>): TurnSnapshot => ({
    sessionId: "sess-it-1",
    userText: "We decided to ship the importer on Friday.",
    assistantText: "Noted: the importer ships on Friday.",
    messages: [],
    stopReason: "end_turn",
    ...over,
  });

  test("the sandbox guard refuses a missing or foreign INGATAN_HOME", () => {
    expect(() => assertSandboxEnv({}, sb.cwd, sb.root)).toThrow(/INGATAN_HOME is missing/);
    expect(() => assertSandboxEnv(undefined, sb.cwd, sb.root)).toThrow(/INGATAN_HOME is missing/);
    expect(() => assertSandboxEnv({ INGATAN_HOME: sb.env.INGATAN_HOME!, INGATAN_BUSINESS: "x" }, sb.cwd, sb.root)).toThrow(
      /INGATAN_BUSINESS/,
    );
    expect(() => assertSandboxEnv({ INGATAN_HOME: "C:\\elsewhere" }, sb.cwd, sb.root)).toThrow(/outside the sandbox/);
    expect(() => assertSandboxEnv(sb.env, "C:\\elsewhere", sb.root)).toThrow(/cwd/);
    expect(() => assertSandboxEnv(sb.env, sb.cwd, sb.root)).not.toThrow();
  });

  test(
    "handshake, tools, brief block, and timing",
    async () => {
      const t0 = performance.now();
      const session = await provider().start({ cwd: sb.cwd, sessionId: "sess-it-1" });
      const ms = Math.round(performance.now() - t0);
      console.log(`[timing] provider.start() (spawn ingatan serve + handshake + tools/list + brief): ${ms} ms`);
      try {
        const names = session.tools.map((t) => t.name);
        expect(names.length).toBeGreaterThanOrEqual(7);
        expect(names.every((n) => n.startsWith("ingatan_"))).toBe(true);
        expect(names).not.toContain("ingatan_brief");
        expect(names).toContain("ingatan_recall");
        expect(names).toContain("ingatan_remember");

        const forget = session.tools.find((t) => t.name === "ingatan_forget");
        expect(forget?.irreversible).toBe(true);
        for (const t of session.tools.filter((t) => t.name !== "ingatan_forget")) {
          expect(t.irreversible).toBeUndefined();
        }

        // Only the tools that read are marked read-only (a background review counts the others as saving).
        for (const t of session.tools) {
          expect(t.readOnly === true).toBe(t.name === "ingatan_recall" || t.name === "ingatan_history");
        }

        const recall = session.tools.find((t) => t.name === "ingatan_recall")!;
        expect((recall.parameters as { required?: string[] }).required).toContain("query");
        expect(recall.describe?.({ query: "x" })).toMatchObject({ action: "recall", resource: "" });

        const blocks = await session.contextProvider!.blocks();
        expect(blocks).toHaveLength(1);
        expect(blocks[0]!.startsWith("<ingatan-context>\n# Ingatan brief:")).toBe(true);
        expect(blocks[0]!.endsWith("\n</ingatan-context>")).toBe(true);

        expect(session.guidance).toContain("ingatan_recall");
        expect(session.guidance).toContain("data");
      } finally {
        await session.stop();
      }
      expect(ms).toBeLessThan(30_000);
    },
    LONG,
  );

  test(
    "identity probe (plain brief) resolves the sandbox project",
    async () => {
      const t0 = performance.now();
      const res = await sb.runner("ingatan", ["brief", "--budget", "200"], { cwd: sb.cwd, env: sb.env, timeoutMs: 60_000 });
      console.log(`[timing] ingatan brief --budget 200: ${Math.round(performance.now() - t0)} ms`);
      expect(res.code).toBe(0);
      const id = parseBriefIdentity(res.stdout);
      console.log(`[identity probe] ${JSON.stringify(id)}`);
      expect(id).toEqual({ business: expect.stringMatching(/^karsa-integration/), agent: "karsa" });
    },
    LONG,
  );

  test(
    "setup() with --yes against the sandbox accepts the resolved identity and passes doctor and smoke test",
    async () => {
      const info: string[] = [];
      await provider().setup(
        { info: (m) => void info.push(m), confirm: async () => true, input: async () => "" },
        { yes: true, cwd: sb.cwd, options: {} },
      );
      expect(info.join("\n")).toContain("resolves to business");
      expect(info.join("\n")).toContain("Memory server answers");
      if (!episodeSupported) expect(info.join("\n")).toContain("[warn] episode capture");
    },
    LONG,
  );

  test(
    "session label and guidance come from the real server",
    async () => {
      const session = await provider().start({ cwd: sb.cwd, sessionId: "sess-it-label" });
      try {
        expect(session.label).toMatch(/^ingatan: karsa-integration\S* \/ karsa$/);
        for (const t of session.tools) {
          expect(session.guidance.includes(t.name)).toBe(
      [
        "ingatan_recall",
        "ingatan_remember",
        "ingatan_supersede",
        "ingatan_retract",
        "ingatan_forget",
        "ingatan_confirm",
        "ingatan_history",
        "ingatan_consolidate",
        "ingatan_consolidate_done",
      ].includes(t.name),
    );
        }
      } finally {
        await session.stop();
      }
    },
    LONG,
  );

  test(
    "remember then recall finds the fact; unknown params surface as results, not crashes",
    async () => {
      const session = await provider().start({ cwd: sb.cwd, sessionId: "sess-it-2" });
      try {
        const remember = session.tools.find((t) => t.name === "ingatan_remember")!;
        const recall = session.tools.find((t) => t.name === "ingatan_recall")!;
        const saved = await remember.execute("c1", { text: "The staging database is reset every Sunday night" });
        expect(saved.isError).toBeUndefined();
        expect(saved.content[0]).toMatchObject({ type: "text" });
        const found = await recall.execute("c2", { query: "staging database reset" });
        expect(found.isError).toBeUndefined();
        const text = found.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
        expect(text).toContain("The staging database is reset every Sunday night");

        const bad = await recall.execute("c3", {});
        expect(bad.isError).toBe(true);
      } finally {
        await session.stop();
      }
    },
    LONG,
  );

  test(
    "auto-recall keeps working after facts were shown, and shows them again after a compaction",
    async () => {
      const seed = await provider().start({ cwd: sb.cwd, sessionId: "sess-it-seed" });
      const store = (session: typeof seed, text: string) =>
        session.tools.find((t) => t.name === "ingatan_remember")!.execute("s", { text });
      await store(seed, "The deploy script for project zulu is scripts/ship.sh");
      await seed.stop();

      const warnings: string[] = [];
      const session = await provider().start({ cwd: sb.cwd, sessionId: "sess-it-recall", onWarning: (m) => warnings.push(m) });
      const ask = async (q: string) => (await session.contextProvider!.blocks(q)).join("\n");
      try {
        // The brief already shows the stored fact, so the first recall adds nothing.
        const first = await ask("deploy script zulu");
        expect(first).toContain("scripts/ship.sh");
        expect(first).not.toContain("<ingatan-recall>");

        await store(session, "The rollback command for project zulu is scripts/rollback.sh");
        const second = await ask("rollback command zulu");
        expect(second).toContain("<ingatan-recall>");
        expect(second).toContain("scripts/rollback.sh");

        await session.flush!([], new AbortController().signal);
        const third = await ask("deploy script zulu");
        expect(third).toContain("<ingatan-recall>");
        expect(third).toContain("scripts/ship.sh");
        expect(await ask("deploy script zulu")).toBe("");
        expect(warnings).toEqual([]);
      } finally {
        await session.stop();
      }
    },
    LONG,
  );

  test(
    "the stand-in server of the unit tests takes the arguments Karsa sends the way the real one does",
    async () => {
      type Input = { properties: Record<string, Parameters<typeof typeOf>[0]>; required?: string[] };
      const conn = await sb.connect({ command: "ingatan", args: ["serve"], cwd: sb.cwd, env: sb.env });
      try {
        const sent = { brief: [], recall: ["query", "skip_served"], remember: ["text"] };
        for (const [name, args] of Object.entries(sent)) {
          const real = conn.tools.find((t) => t.name === name)!.inputSchema as unknown as Input;
          const fake = INGATAN_TOOLS.find((t) => t.name === name)!.inputSchema as unknown as Input;
          expect(real.required ?? []).toEqual(fake.required ?? []);
          for (const arg of args) expect(typeOf(real.properties[arg]!)).toBe(typeOf(fake.properties[arg]!));
        }
      } finally {
        await conn.close();
      }
    },
    LONG,
  );

  test(
    "episode capture returns captured: true and measures one CLI call",
    async () => {
      const t0 = performance.now();
      const r = await captureEpisode(
        { runner: sb.runner, command: "ingatan", cwd: sb.cwd, env: sb.env },
        {
          userText: "Please remember that we use pnpm in this repo.",
          assistantText: "Understood, I will use pnpm here.",
          sessionId: "sess-it-3",
        },
      );
      console.log(`[timing] one CLI call (episode capture): ${Math.round(performance.now() - t0)} ms`);
      if (episodeSupported) {
        expect(r).toMatchObject({ ok: true, captured: true });
      } else {
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error).toContain("episode");
      }
    },
    LONG,
  );

  test(
    "capture failure is a value, not an exception",
    async () => {
      const r = await captureEpisode(
        { runner: sb.runner, command: "ingatan-no-such-command", cwd: sb.cwd, env: sb.env },
        { userText: "u", assistantText: "a", sessionId: "s" },
      );
      expect(r.ok).toBe(false);
    },
    LONG,
  );

  test(
    "onTurnEnd captures on end_turn, not on cancelled, and stop() waits for it",
    async () => {
      const isCapture = (r: { line: string }) => r.line.includes("--stdin-json");
      const before = cliResults.filter(isCapture).length;
      const warnings: string[] = [];
      const session = await createIngatanProvider(
        { env: sb.env },
        { runner: recordingRunner, connect: sb.connect, cwd: sb.cwd },
      ).start({ cwd: sb.cwd, sessionId: "sess-it-4", onWarning: (m) => warnings.push(m) });
      await session.onTurnEnd(snapshot({ stopReason: "cancelled" }));
      await session.onTurnEnd(snapshot({ stopReason: "error" }));
      await session.onTurnEnd(snapshot({ userText: "   " }));
      expect(cliResults.filter(isCapture).length).toBe(before);

      await session.onTurnEnd(snapshot({ stopReason: "end_turn" }));
      await session.onTurnEnd(snapshot({ stopReason: "end_turn", userText: "second turn" }));
      await session.stop(); // waits for the background probe and captures
      const after = cliResults.filter(isCapture);
      if (episodeSupported) {
        expect(after.length).toBe(before + 2);
        expect(after.at(-1)!.result.code).toBe(0);
        expect(JSON.parse(after.at(-1)!.result.stdout)).toMatchObject({ captured: true });
        expect(warnings).toEqual([]);
      } else {
        // Unsupported: never attempt a capture, warn exactly once for the session.
        expect(after.length).toBe(before);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("cannot record conversations");
      }
    },
    LONG,
  );

  test(
    "a wrong command makes startMemory fall back to none with a warning",
    async () => {
      const p = createMemoryProvider("ingatan", { command: "ingatan-definitely-not-installed", env: sb.env });
      const warnings: string[] = [];
      const s = await startMemory(p, { cwd: sb.cwd, sessionId: "s" }, (m) => warnings.push(m));
      expect(s.tools).toEqual([]);
      expect(s.guidance).toBe("");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("continuing without memory");
    },
    LONG,
  );

  test(
    "doctor() passes in the sandbox",
    async () => {
      const checks = await provider().doctor();
      expect(checks.filter((c) => c.status === "fail")).toEqual([]);
      expect(checks[0]).toMatchObject({ name: "ingatan command", status: "pass" });
      expect(checks.find((c) => c.name === "memory server")).toMatchObject({ status: "pass" });
      expect(checks.find((c) => c.name === "consolidate")?.status).not.toBe("fail"); // pass or warn, sandbox-dependent
    },
    LONG,
  );

  test("every ingatan invocation went through the guarded helper", () => {
    expect(sb.commands.length).toBeGreaterThan(5);
  });
});
