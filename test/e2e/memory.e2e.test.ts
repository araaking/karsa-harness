// End-to-end with the REAL memory provider, inside the ingatan sandbox (test/memory/sandbox.ts):
// INGATAN_HOME is a temp folder, the working directory is the sandbox project, KARSA_HOME is a temp
// folder. `runKarsa` refuses to spawn otherwise. Skipped with a clear message when `ingatan` is not
// on PATH. The model is the scripted fake server; no real provider is involved.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../src/config";
import { EPISODE_UNSUPPORTED_WARNING } from "../../src/memory/ingatan/provider";
import { createSandbox, ingatanOnPath, type Sandbox } from "../memory/sandbox";
import { toolResultText, type ChatRequestBody } from "./fake-openai";
import { AcpProcClient } from "./acp-client";
import { runKarsa, startKarsa } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, assertLogShape, makeFixture, ofType, readSession, sessionFolders, type Fixture } from "./support";

const available = ingatanOnPath();
if (!available) console.warn("SKIPPED e2e memory tests: the `ingatan` program is not on PATH.");

const TIMEOUT = 300_000;
const FACT = "The Karsa e2e canary fact: the zebra-quartz-4417 release train departs every Thursday.";
const withKey = { [KEY_NAME]: KEY_VALUE };

let sandbox: Sandbox | undefined;
let fx: Fixture | undefined;
let episodeSupported = false;

beforeAll(async () => {
  if (!available) return;
  sandbox = await createSandbox("e2e-memory");
  // Capability probe through the guarded runner (INGATAN_HOME and cwd inside the sandbox).
  const probe = await sandbox.runner("ingatan", ["episode", "capture", "--help"], { cwd: sandbox.cwd, env: sandbox.env, timeoutMs: 120_000 });
  episodeSupported = probe.code === 0;
  console.log(
    episodeSupported
      ? "[e2e memory] this ingatan HAS `episode capture`: expecting no recording warning and a successful capture"
      : "[e2e memory] this ingatan has NO `episode capture`: expecting exactly one recording warning per run",
  );
}, 300_000);

afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
});
afterAll(() => {
  sandbox?.cleanup();
});

function userTextOf(body: ChatRequestBody): string {
  const m = body.messages.find((x) => x.role === "user");
  return m?.content ?? "";
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function assertRecordingStderr(stderr: string): void {
  if (episodeSupported) {
    expect(stderr).not.toContain(EPISODE_UNSUPPORTED_WARNING);
    expect(stderr).not.toContain("episode capture failed");
  } else {
    // Exactly one warning per run, however many turns the run had.
    expect(count(stderr, EPISODE_UNSUPPORTED_WARNING)).toBe(1);
  }
}

describe.skipIf(!available)("e2e: real memory provider in the sandbox", () => {
  test(
    "7. run A remembers a fact, run B (a new process) recalls it",
    async () => {
      const sb = sandbox!;
      const started = Date.now();
      fx = makeFixture([
        { toolCalls: [{ id: "call_mem_1", name: "ingatan_remember", args: { text: FACT } }] },
        { text: "Sudah saya simpan." },
        { toolCalls: [{ id: "call_mem_2", name: "ingatan_recall", args: { query: "zebra-quartz-4417 release train" } }] },
        { text: "Kereta rilis berangkat hari Kamis." },
      ]);
      fx.writeConfig("default");
      const opts = { karsaHome: fx.home, cwd: sb.cwd, memory: { sandbox: sb }, env: withKey } as const;

      // Run A
      const a = await runKarsa(["run", "-p", "Ingat fakta ini untuk sesi berikutnya."], opts);
      expect(a.code, a.stderr).toBe(0);
      expect(a.stdout).toBe("Sudah saya simpan.\n");
      assertRecordingStderr(a.stderr);

      const first = fx.fake.requests[0]!.body;
      const system = first.messages.find((m) => m.role === "system")!.content!;
      expect(system).toContain("ingatan_recall");
      expect(system).toContain("long-term memory");
      const user = userTextOf(first);
      expect(user).toContain("<environment>");
      expect(user).toContain("<ingatan-context>");
      const toolNames = (first.tools ?? []).map((t) => t.function.name);
      expect(toolNames).toContain("ingatan_recall");
      expect(toolNames).toContain("ingatan_remember");
      expect(toolNames.some((n) => /brief/.test(n))).toBe(false);

      const saved = toolResultText(fx.fake.requests[1]!.body, "call_mem_1")!;
      console.log(`[e2e memory] remember result: ${saved.slice(0, 160)}`);
      expect(saved).toMatch(/^Saved as /);
      expect(saved).not.toMatch(/error|failed|denied/i);

      // Run B: a new process.
      const b = await runKarsa(["run", "-p", "Apa yang kamu ingat tentang kereta rilis?"], opts);
      expect(b.code, b.stderr).toBe(0);
      expect(b.stdout).toBe("Kereta rilis berangkat hari Kamis.\n");
      assertRecordingStderr(b.stderr);
      const recalled = toolResultText(fx.fake.requests[3]!.body, "call_mem_2")!;
      expect(recalled).toContain("zebra-quartz-4417");

      expect(fx.fake.remaining()).toBe(0);
      const folders = sessionFolders(fx.home);
      expect(folders).toHaveLength(2);
      for (const f of folders) {
        const { lines, raw } = await readSession(f);
        assertLogShape(lines);
        expect(ofType(lines, "permission/decision").every((l) => l.data!.decision === "allow")).toBe(true);
        expect(raw).not.toContain(KEY_VALUE);
      }
      console.log(`[e2e memory] scenario 7 wall time: ${((Date.now() - started) / 1000).toFixed(1)} s`);
    },
    TIMEOUT,
  );

  test(
    "8. karsa setup --yes with the real provider accepts the identity the sandbox project already has",
    async () => {
      const sb = sandbox!;
      const started = Date.now();
      fx = makeFixture([]);
      const r = await runKarsa(
        ["setup", "--yes", "--provider", "openai-compat", "--model", "fake-model", "--base-url", fx.fake.baseUrl, "--key-env", KEY_NAME],
        { karsaHome: fx.home, cwd: sb.cwd, memory: { sandbox: sb }, env: withKey },
      );
      expect(r.code, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("This folder resolves to business");
      expect(r.stdout).toContain("Config written to");
      expect(r.stdout).toMatch(/Memory server answers with \d+ tools\./);
      expect(r.stdout).not.toMatch(/\[FAIL\]/);
      // The sandbox project already has an identity, so setup must not have asked for or created one.
      expect(r.stdout).not.toContain("Running: ingatan setup");

      const config = parseConfig(readFileSync(join(fx.home, "config.toml"), "utf8"), { defaultMemoryProvider: "ingatan" });
      expect(config.memory.provider).toBe("ingatan");
      expect(config.llm.apiKeyEnv).toBe(KEY_NAME);
      console.log(`[e2e memory] scenario 8 wall time: ${((Date.now() - started) / 1000).toFixed(1)} s`);
    },
    TIMEOUT,
  );
});

describe.skipIf(!available)("e2e v0.3: karsa acp with the real memory provider in the sandbox", () => {
  test(
    "9. a session over ACP uses the real memory (recall, default-allowed), stdout stays protocol, warnings go to stderr, EOF exits 0 and stops the memory server",
    async () => {
      const sb = sandbox!;
      fx = makeFixture([
        { toolCalls: [{ id: "call_mem_1", name: "ingatan_recall", args: { query: "anything at all" } }] },
        { text: "Checked memory." },
      ]);
      fx.writeConfig("default");
      const proc = startKarsa(["acp"], { karsaHome: fx.home, cwd: sb.cwd, memory: { sandbox: sb }, env: withKey, timeoutMs: 280_000 });
      const client = new AcpProcClient(proc);
      try {
        await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const { sessionId } = await client.call("session/new", { cwd: sb.cwd, mcpServers: [] });
        const res = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Check your memory." }] });
        expect(res.result).toEqual({ stopReason: "end_turn" });
        // no permission question: memory reads are allowed by default
        expect(client.messages.some((m) => m.method === "session/request_permission")).toBe(false);
        const call = client.updates().filter((u) => u.toolCallId === "call_mem_1");
        expect(call[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "search" });
        expect(call.map((u) => u.status ?? "-")).toEqual(["pending", "-", "in_progress", "completed"]);
        const request = fx.fake.requests[0]!.body;
        expect(userTextOf(request)).toContain("<ingatan-context>");
        proc.endInput();
        expect(await proc.exited).toBe(0);
        client.close();
        expect(client.badLines).toEqual([]);
        assertRecordingStderr(proc.stderr());
        expect(proc.stdoutLines.join("\n")).not.toContain("ingatan-context");
      } finally {
        client.close();
        proc.kill();
      }
    },
    TIMEOUT,
  );
});
