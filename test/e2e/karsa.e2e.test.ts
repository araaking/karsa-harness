// End-to-end: the REAL CLI as a subprocess, talking to a scripted fake of the OpenAI streaming
// endpoint. Memory is off here (provider "none"); the real memory provider is in memory.e2e.test.ts.
// Real tools run on this machine, so the scripts only use harmless commands inside the temp project.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../src/config";
import { toolResultText } from "./fake-openai";
import { runKarsa } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, assertLogShape, makeFixture, ofType, readSession, sessionFolders, type Fixture } from "./support";

const TIMEOUT = 90_000;
let fx: Fixture | undefined;
afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
});

const withKey = { [KEY_NAME]: KEY_VALUE };

async function run(f: Fixture, args: string[]) {
  return runKarsa(args, { karsaHome: f.home, cwd: f.proj, memory: "none", env: withKey });
}

describe("e2e: tool loop, permissions, output modes (memory none)", () => {
  test(
    "1. write then bash cat with real tools; non-ASCII survives Git Bash; the log is complete",
    async () => {
      const content = "Halo dunia, ini kalimat Indonesia: café, cinta tanah air — selamat pagi \u{1F305}\nBaris kedua: ñandú\n";
      fx = makeFixture([
        { toolCalls: [{ id: "call_write_1", name: "write", args: { path: "notes.txt", content } }] },
        { toolCalls: [{ id: "call_bash_1", name: "bash", args: { command: "cat notes.txt" } }] },
        { text: "Selesai: file dibuat dan dibaca kembali." },
      ]);
      fx.writeConfig("none");
      const r = await run(fx, ["run", "-p", "buat file notes.txt lalu bacakan", "--allow", "write"]);

      expect(r.timedOut).toBe(false);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe("Selesai: file dibuat dan dibaca kembali.\n");
      expect(readFileSync(join(fx.proj, "notes.txt"), "utf8")).toBe(content);

      const reqs = fx.fake.requests;
      expect(reqs).toHaveLength(3);
      expect(fx.fake.remaining()).toBe(0);
      expect(reqs[0]!.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
      expect(toolResultText(reqs[1]!.body, "call_write_1")).toContain("Created");
      const cat = toolResultText(reqs[2]!.body, "call_bash_1")!;
      expect(cat).toContain("Halo dunia, ini kalimat Indonesia: café, cinta tanah air — selamat pagi \u{1F305}");
      expect(cat).toContain("Baris kedua: ñandú");
      expect(cat).toMatch(/\[exit 0, [\d.]+s\]/);

      const folders = sessionFolders(fx.home);
      expect(folders).toHaveLength(1);
      const { lines, raw } = await readSession(folders[0]!);
      assertLogShape(lines);
      expect(ofType(lines, "tool/call").map((l) => l.data!.name)).toEqual(["write", "bash"]);
      const decisions = ofType(lines, "permission/decision");
      expect(decisions.map((l) => l.data!.decision)).toEqual(["allow", "allow"]);
      expect(decisions.map((l) => l.data!.source)).toEqual(["rule", "rule"]);
      const results = ofType(lines, "tool/result");
      expect(results).toHaveLength(2);
      expect(results.every((l) => l.data!.isError === false)).toBe(true);
      expect(ofType(lines, "turn/end").map((l) => l.data!.reason)).toEqual(["end_turn"]);
      expect(raw).not.toContain(KEY_VALUE);

      const outputPath = results[1]!.data!.outputPath as string;
      expect(outputPath).toBe(join(folders[0]!, "outputs", "call_bash_1.txt"));
      expect(readdirSync(join(folders[0]!, "outputs"))).toEqual(["call_bash_1.txt"]);
      expect(readFileSync(outputPath, "utf8")).toBe(content);
    },
    TIMEOUT,
  );

  test(
    "2. unattended run denies a compound bash command; the model sees it and the run still exits 0",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_deny_1", name: "bash", args: { command: "echo hello > out.txt" } }] },
        { text: "Mengerti, saya tidak menulis file itu." },
      ]);
      fx.writeConfig("none");
      const r = await run(fx, ["run", "-p", "tulis out.txt"]);

      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe("Mengerti, saya tidak menulis file itu.\n");
      expect(existsSync(join(fx.proj, "out.txt"))).toBe(false);
      expect(toolResultText(fx.fake.requests[1]!.body, "call_deny_1")).toContain("Permission denied");

      const { lines } = await readSession(sessionFolders(fx.home)[0]!);
      assertLogShape(lines);
      const d = ofType(lines, "permission/decision");
      expect(d).toHaveLength(1);
      expect(d[0]!.data).toMatchObject({ name: "bash", decision: "deny", source: "unattended" });
      expect(ofType(lines, "tool/result")[0]!.data!.isError).toBe(true);
    },
    TIMEOUT,
  );

  test(
    "3. the hard deny list beats --allow-all (bare `shutdown`, which only prints usage even if it ran)",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_hard_1", name: "bash", args: { command: "shutdown" } }] },
        { text: "Perintah itu diblokir." },
      ]);
      fx.writeConfig("none");
      const r = await run(fx, ["run", "-p", "matikan komputer", "--allow-all"]);

      expect(r.code, r.stderr).toBe(0);
      const result = toolResultText(fx.fake.requests[1]!.body, "call_hard_1")!;
      expect(result).toContain("Permission denied");
      expect(result).toContain("blocked");
      const folder = sessionFolders(fx.home)[0]!;
      const { lines } = await readSession(folder);
      const d = ofType(lines, "permission/decision");
      expect(d).toHaveLength(1);
      expect(d[0]!.data).toMatchObject({ decision: "deny", source: "rule" });
      // The command never ran, so there is no bash output file.
      expect(existsSync(join(folder, "outputs"))).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "4. --json: stdout is only JSON lines, from agent_start to agent_end (end_turn)",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_ls_1", name: "bash", args: { command: "ls" } }] },
        { text: "Folder kosong." },
      ]);
      fx.writeConfig("none");
      const r = await run(fx, ["run", "-p", "lihat folder", "--json"]);

      expect(r.code, r.stderr).toBe(0);
      const lines = r.stdout.split("\n").filter((l) => l !== "");
      expect(lines.length).toBeGreaterThan(4);
      const events = lines.map((l) => JSON.parse(l) as { type: string; stopReason?: string });
      expect(events[0]!.type).toBe("agent_start");
      expect(events[events.length - 2]).toMatchObject({ type: "agent_end", stopReason: "end_turn" });
      expect(events[events.length - 1]).toMatchObject({ type: "result", exitCode: 0, text: "Folder kosong." });
      expect(events.some((e) => e.type === "tool_execution_end")).toBe(true);
      expect(r.stdout.endsWith("\n")).toBe(true);
    },
    TIMEOUT,
  );

  test(
    "4b. a piped prompt: stdin reaches the model, the result line lists the denial, the ledger gets one line",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_w", name: "write", args: { path: "o.txt", content: "x" } }] },
        { text: "Selesai." },
      ]);
      fx.writeConfig("none");
      const r = await runKarsa(["run", "--json"], {
        karsaHome: fx.home,
        cwd: fx.proj,
        memory: "none",
        env: withKey,
        stdin: "prompt dari pipa\n",
      });

      expect(r.code, r.stderr).toBe(0);
      expect(JSON.stringify(fx.fake.requests[0]!.body)).toContain("prompt dari pipa");
      const result = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { type: string; denied: { allowWith?: string }[] };
      expect(result.type).toBe("result");
      expect(result.denied.map((d) => d.allowWith)).toEqual(['--allow "write"']);
      const [month] = readdirSync(join(fx.home, "spend"));
      const ledger = readFileSync(join(fx.home, "spend", month!), "utf8").split("\n").filter((l) => l !== "");
      expect(ledger).toHaveLength(1);
      expect(JSON.parse(ledger[0]!)).toMatchObject({ surface: "run", kind: "prompt" });
    },
    TIMEOUT,
  );

  test(
    "5. a reply cut off by the output limit exits 3 with a plain explanation on stderr",
    async () => {
      fx = makeFixture([{ text: "Jawaban yang terpotong di teng", finishReason: "length" }]);
      fx.writeConfig("none");
      const r = await run(fx, ["run", "-p", "ceritakan panjang sekali"]);

      expect(r.code).toBe(3);
      expect(r.stderr).toContain("Stopped: the model hit its output limit before it finished.");
      const { lines } = await readSession(sessionFolders(fx.home)[0]!);
      expect(ofType(lines, "turn/end")[0]!.data!.reason).toBe("max_tokens");
    },
    TIMEOUT,
  );
});

describe("e2e: a model server that never answers", () => {
  test(
    "7a. the request times out, is retried, and karsa run exits 1 with a plain explanation instead of hanging",
    async () => {
      fx = makeFixture(Array.from({ length: 3 }, () => ({ hang: true })));
      // A connect timeout is retried once: two attempts of 0.3 s.
      fx.writeConfig("none", "connect_timeout_s = 0.3\n");
      const started = Date.now();
      const r = await runKarsa(["run", "-p", "hello"], { karsaHome: fx.home, cwd: fx.proj, memory: "none", env: withKey, timeoutMs: 40_000 });
      const seconds = (Date.now() - started) / 1000;
      console.log(`[e2e timeout] exit ${r.code} after ${seconds.toFixed(1)} s; stderr:\n${r.stderr}`);

      expect(r.timedOut).toBe(false);
      expect(r.code).toBe(1);
      expect(seconds).toBeLessThan(25);
      expect(r.stderr).toContain("The request failed: Network error: No response from the server within 300 ms (llm.connect_timeout_s in the config)");
      expect(fx.fake.requests).toHaveLength(2);
      expect(r.stdout).toBe("");
    },
    TIMEOUT,
  );
});

describe("e2e: setup and doctor (memory none)", () => {
  test(
    "6. setup writes a valid config; doctor passes with the key variable set and fails naming it when not",
    async () => {
      fx = makeFixture([]);
      const base = { karsaHome: fx.home, cwd: fx.proj, memory: "none" as const };

      const setup = await runKarsa(
        ["setup", "--memory", "none", "--yes", "--provider", "openai-compat", "--model", "x", "--base-url", fx.fake.baseUrl, "--key-env", KEY_NAME],
        { ...base, env: withKey },
      );
      expect(setup.code, setup.stderr).toBe(0);
      expect(setup.stdout).toContain("Memory is off");
      expect(setup.stdout).toContain("Config written to");
      const text = readFileSync(join(fx.home, "config.toml"), "utf8");
      expect(text).not.toContain(KEY_VALUE);
      const config = parseConfig(text, { defaultMemoryProvider: "ingatan" });
      expect(config.llm).toMatchObject({ provider: "openai-compat", model: "x", baseUrl: fx.fake.baseUrl, apiKeyEnv: KEY_NAME });
      expect(config.memory.provider).toBe("none");

      const ok = await runKarsa(["doctor"], { ...base, env: withKey });
      expect(ok.code, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toMatch(/^\[pass\] bun: Bun /m);
      expect(ok.stdout).toMatch(/^\[pass\] config: .*config\.toml is valid$/m);
      expect(ok.stdout).toContain(`[pass] api key: ${KEY_NAME} is set`);
      expect(ok.stdout).toMatch(/^\[pass\] shell: /m);
      expect(ok.stdout).toContain("[skip] memory: provider is none; no memory checks");
      expect(ok.stdout).toContain("No check failed.");

      const bad = await runKarsa(["doctor"], { ...base });
      expect(bad.code).toBe(1);
      expect(bad.stdout).toContain(`[FAIL] api key: ${KEY_NAME} is not set`);
      expect(bad.stdout).toContain("1 check FAILED.");
    },
    TIMEOUT,
  );
});
