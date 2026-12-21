import { describe, expect, test } from "bun:test";
import type { SetupIO } from "../../src/memory";
import type { CliResult, CliRunner } from "../../src/memory/ingatan/cli-runner";
import { isCriticalCheck, judgeDoctor, parseDoctorOutput } from "../../src/memory/ingatan/doctor";
import type { McpConnection } from "../../src/memory/ingatan/mcp";
import { createIngatanProvider } from "../../src/memory/ingatan/provider";

/** The output of `ingatan doctor` 0.2.0 on the owner's machine (user name and slashes shortened), exit code 1. */
const REAL = [
  "[pass] python: Python 3.14.3",
  "[pass] fts5: FTS5 (SQLite 3.50.4)",
  "[pass] trigram: FTS5 trigram tokenizer (SQLite 3.50.4)",
  "[pass] fts secure-delete: FTS5 secure-delete (SQLite 3.50.4)",
  "[pass] config: business personal, agent karsa",
  "[pass] embeddings: none (FTS5 only)",
  "[pass] database personal: C:/Users/x/.ingatan/personal.db at schema version 17",
  "[pass] database global: C:/Users/x/.ingatan/global.db at schema version 17",
  "[pass] data folder: C:/Users/x/.ingatan is writable",
  "[pass] tokens: 0 HTTP access token(s) in C:/Users/x/.ingatan/tokens.json",
  "[FAIL] capture: last episode none, 0 waiting for digest, 2 pending prompt(s), hooks installed",
  "       2 pending prompt file(s) waiting in C:/Users/x/.ingatan/pending (oldest 19m) with no captured episodes: Stop hook may not be running or finishing. Run `ingatan hooks install` and inspect `capture-errors.log`.",
  "       capture-errors.log has recent error(s) (boom). Inspect `C:/Users/x/.ingatan/capture-errors.log`.",
  "       integrations: configured: claude-code; detected unconfigured: antigravity, codex, opencode, pi, hermes",
  "",
  "1 check(s) failed.",
  "",
].join("\n");

describe("parseDoctorOutput", () => {
  test("continuation lines attach to the check above, and the summary is not a check", () => {
    const checks = parseDoctorOutput(REAL);
    expect(checks).toHaveLength(11);
    const capture = checks[checks.length - 1]!;
    expect(capture.name).toBe("capture");
    expect(capture.status).toBe("fail");
    expect(capture.detail.split("\n")).toHaveLength(4);
    expect(capture.detail.split("\n")[0]).toStartWith("last episode none");
    expect(capture.detail).toContain("Run `ingatan hooks install`");
    expect(capture.detail).toContain("detected unconfigured: antigravity");
    expect(checks.slice(0, -1).every((c) => c.status === "pass" && !c.detail.includes("\n"))).toBe(true);
    expect(checks[6]).toEqual({ name: "database personal", status: "pass", detail: "C:/Users/x/.ingatan/personal.db at schema version 17" });
  });

  test("an indented line after a blank line or before any check is not a continuation", () => {
    const checks = parseDoctorOutput("   stray\n[pass] a: x\n\n   after blank\n[warn] b: y\n  more\n");
    expect(checks).toEqual([
      { name: "a", status: "pass", detail: "x" },
      { name: "b", status: "warn", detail: "y\nmore" },
    ]);
  });
});

describe("isCriticalCheck", () => {
  test.each(["python", "fts5", "config", "database personal", "database global", "database x", "data folder", "Python", "DATABASE personal"])(
    "%s is critical",
    (n) => expect(isCriticalCheck(n)).toBe(true),
  );
  test.each(["capture", "embeddings", "tokens", "trigram", "fts secure-delete", "integrations", "a-future-check", "databases", "data", "fts"])(
    "%s is not critical",
    (n) => expect(isCriticalCheck(n)).toBe(false),
  );
});

describe("judgeDoctor", () => {
  test("the real sample: capture becomes a warning and nothing blocks", () => {
    const v = judgeDoctor(parseDoctorOutput(REAL), 1, REAL);
    expect(v.blocking).toBeUndefined();
    expect(v.ignored).toEqual(["capture"]);
    expect(v.checks[v.checks.length - 1]).toMatchObject({ name: "capture", status: "warn" });
  });
  test("a critical failure blocks, even with warnings next to it", () => {
    const v = judgeDoctor(parseDoctorOutput("[FAIL] database global: locked\n[FAIL] capture: x\n"), 1, "");
    expect(v.blocking).toContain("database global");
    expect(v.blocking).not.toContain("capture");
  });
  test("a non-zero exit nobody explains blocks, and so does unparseable output", () => {
    expect(judgeDoctor([], 1, "Traceback...").blocking).toContain("Traceback");
    expect(judgeDoctor(parseDoctorOutput("[pass] python: ok\n"), 2, "").blocking).toContain("exit 2");
    expect(judgeDoctor([], null, "timed out").blocking).toBeDefined();
  });
  test("exit 0 with warnings is fine", () => {
    expect(judgeDoctor(parseDoctorOutput("[warn] embeddings: none\n"), 0, "").blocking).toBeUndefined();
  });
});

// ---- through the provider, with a fake runner ----

type Table = Record<string, Partial<CliResult>>;
function fake(table: Table): CliRunner {
  return async (command, args) => {
    const line = `${command} ${args.join(" ")}`;
    const key = Object.keys(table)
      .sort((a, b) => b.length - a.length)
      .find((k) => line === k || line.startsWith(`${k} `));
    if (key === undefined) return { code: null, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "", ...table[key]! };
  };
}
const base = (doctor: Partial<CliResult>): Table => ({
  "ingatan --version": { stdout: "ingatan 0.2.0\n" },
  "ingatan brief --budget 200": { stdout: "\n# Ingatan brief: acme / karsa\n" },
  "ingatan doctor": doctor,
  "ingatan episode capture --help": { stdout: "Usage: ingatan episode capture [OPTIONS]\n" },
});
const connect = async (): Promise<McpConnection> => ({
  tools: ["brief", "recall", "remember"].map((name) => ({ name, description: "", inputSchema: {} })),
  callTool: async () => ({ texts: [], isError: false }),
  close: async () => {},
});
const makeIO = () => {
  const info: string[] = [];
  const sio: SetupIO = { info: (m) => void info.push(m), confirm: async (_q, d) => d, input: async (_q, d) => d ?? "" };
  return { sio, info };
};
const setupOpts = { yes: true, cwd: "/proj", options: {} };

describe("ingatan setup with the real doctor output", () => {
  test("a failing capture check is printed with its detail, explained, and setup completes", async () => {
    const provider = createIngatanProvider({}, { runner: fake(base({ code: 1, stdout: REAL })), connect, cwd: "/proj" });
    const { sio, info } = makeIO();
    await provider.setup(sio, setupOpts);
    const text = info.join("\n");
    expect(text).toContain("[warn] capture: last episode none");
    expect(text).toContain("Run `ingatan hooks install`");
    expect(text).not.toContain("[fail]");
    expect(text).toContain("Karsa does not depend on this check");
    expect(text).toContain("Memory server answers with 3 tools.");
    expect(text).not.toContain("episode capture:"); // capture exists in this build: no capability warning
  });

  test("every non-critical name is only a warning", async () => {
    for (const name of ["embeddings", "tokens", "trigram", "fts secure-delete", "brand-new-check"]) {
      const runner = fake(base({ code: 1, stdout: `[pass] python: ok\n[FAIL] ${name}: bad\n` }));
      const { sio, info } = makeIO();
      await createIngatanProvider({}, { runner, connect, cwd: "/p" }).setup(sio, setupOpts);
      expect(info.join("\n")).toContain(`[warn] ${name}: bad`);
    }
  });

  test.each(["python", "fts5", "config", "database personal", "data folder"])("a failing critical check (%s) still blocks setup", async (name) => {
    const runner = fake(base({ code: 1, stdout: `[FAIL] ${name}: bad\n   detail line\n` }));
    await expect(createIngatanProvider({}, { runner, connect, cwd: "/p" }).setup(makeIO().sio, setupOpts)).rejects.toThrow(
      /doctor reported problems/,
    );
  });

  test("the smoke test stays a hard gate even when doctor only warns", async () => {
    const noRemember = async (): Promise<McpConnection> => ({
      tools: [{ name: "recall", description: "", inputSchema: {} }],
      callTool: async () => ({ texts: [], isError: false }),
      close: async () => {},
    });
    const provider = createIngatanProvider({}, { runner: fake(base({ code: 1, stdout: REAL })), connect: noRemember, cwd: "/p" });
    await expect(provider.setup(makeIO().sio, setupOpts)).rejects.toThrow(/smoke test failed/);
  });

  test("capability detection: `episode capture --help` with exit 0 and a usage line is supported", async () => {
    const provider = createIngatanProvider({}, { runner: fake(base({ stdout: "[pass] python: ok\n" })), connect, cwd: "/p" });
    const checks = await provider.doctor();
    expect(checks.find((c) => c.name === "episode capture")).toMatchObject({ status: "pass", detail: "supported" });
  });
});

describe("ingatan doctor() (karsa doctor)", () => {
  test("non-critical FAIL is warn, a critical one is fail", async () => {
    const a = await createIngatanProvider({}, { runner: fake(base({ code: 1, stdout: REAL })), connect, cwd: "/p" }).doctor();
    expect(a.find((c) => c.name === "ingatan doctor: capture")).toMatchObject({ status: "warn" });
    expect(a.find((c) => c.name === "ingatan doctor: capture")!.detail).toContain("hooks install");
    expect(a.some((c) => c.status === "fail")).toBe(false);
    expect(a.some((c) => c.name === "ingatan doctor")).toBe(false); // no extra "exit code" failure

    const out = "[pass] python: ok\n[FAIL] database global: locked\n[FAIL] capture: x\n";
    const b = await createIngatanProvider({}, { runner: fake(base({ code: 1, stdout: out })), connect, cwd: "/p" }).doctor();
    expect(b.find((c) => c.name === "ingatan doctor: database global")?.status).toBe("fail");
    expect(b.find((c) => c.name === "ingatan doctor: capture")?.status).toBe("warn");
  });

  test("a non-zero exit with no explanation is still a failure", async () => {
    const p = createIngatanProvider({}, { runner: fake(base({ code: 3, stdout: "[pass] python: ok\n" })), connect, cwd: "/p" });
    const checks = await p.doctor();
    expect(checks.find((c) => c.name === "ingatan doctor")).toMatchObject({ status: "fail", detail: "exit code 3" });
  });
});

describe("formatCheck (karsa doctor output)", () => {
  test("continuation lines of a detail are indented under the check", async () => {
    const { formatCheck } = await import("../../src/cli/commands/doctor");
    expect(formatCheck({ name: "memory/x", status: "warn", detail: "first\nsecond" })).toBe("[warn] memory/x: first\n       second");
    expect(formatCheck({ name: "bun", status: "pass", detail: "Bun 1" })).toBe("[pass] bun: Bun 1");
  });
});
