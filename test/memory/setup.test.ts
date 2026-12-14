import { describe, expect, test } from "bun:test";
import type { SetupIO } from "../../src/memory";
import type { CliResult, CliRunner } from "../../src/memory/ingatan/cli-runner";
import type { McpConnection } from "../../src/memory/ingatan/mcp";
import { createIngatanProvider } from "../../src/memory/ingatan/provider";

type Handler = (args: string[]) => Partial<CliResult> | undefined;
type Table = Record<string, Handler | Partial<CliResult>>;

/** Fake runner: longest matching key prefix wins; unknown commands (or a handler returning undefined) fail to start. */
function fakeRunner(table: Table) {
  const calls: string[] = [];
  const runner: CliRunner = async (command, args) => {
    const line = `${command} ${args.join(" ")}`;
    calls.push(line);
    const key = Object.keys(table)
      .sort((a, b) => b.length - a.length)
      .find((k) => line === k || line.startsWith(`${k} `));
    if (key === undefined) return { code: null, stdout: "", stderr: "not found" };
    const h = table[key]!;
    const r = typeof h === "function" ? h(args) : h;
    if (r === undefined) return { code: null, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "", ...r };
  };
  return { runner, calls };
}

function scriptedIO(answers: { confirms?: boolean[]; inputs?: string[] } = {}) {
  const confirms = [...(answers.confirms ?? [])];
  const inputs = [...(answers.inputs ?? [])];
  const log = { info: [] as string[], confirms: [] as string[], inputs: [] as string[] };
  const io: SetupIO = {
    info: (m) => void log.info.push(m),
    confirm: async (q, def) => {
      log.confirms.push(q);
      return confirms.length > 0 ? confirms.shift()! : def;
    },
    input: async (q, def) => {
      log.inputs.push(q);
      return inputs.length > 0 ? inputs.shift()! : (def ?? "");
    },
  };
  return { io, log };
}

const okConnect = async (): Promise<McpConnection> => ({
  tools: ["brief", "recall", "remember"].map((name) => ({ name, description: "", inputSchema: {} })),
  callTool: async () => ({ texts: [], isError: false }),
  close: async () => {},
});

const DOCTOR_OK = { stdout: "[pass] python: ok\n[pass] config: ok\n\nAll checks passed.\n" };
const resolved = { stdout: "\n# Ingatan brief: acme / karsa\nPending proposals waiting for the user: 0\n" };
const unresolved = { code: 1, stderr: "business not set" };
const PROBE = "ingatan brief --budget 200";

function baseTable(extra: Table = {}): Table {
  return {
    "ingatan --version": { stdout: "ingatan 0.2.0\n" },
    [PROBE]: resolved,
    "ingatan doctor": DOCTOR_OK,
    "ingatan setup": { stdout: "Setup complete.\n" },
    "ingatan episode capture --help": { stdout: "usage" },
    ...extra,
  };
}

const opts = (over: Partial<{ yes: boolean; options: Record<string, string | boolean> }> = {}) => ({
  yes: false,
  cwd: "/proj",
  options: {},
  ...over,
});

function provider(runner: CliRunner, connect = okConnect) {
  return createIngatanProvider({}, { runner, connect });
}

describe("ingatan setup: install and version", () => {
  test("missing command with --yes installs without asking", async () => {
    let installed = false;
    const { runner, calls } = fakeRunner(
      baseTable({
        "ingatan --version": () => (installed ? { stdout: "ingatan 0.2.0" } : undefined),
        "uv --version": { stdout: "uv 0.5.0" },
        "uv tool install ingatan": () => ((installed = true), {}),
      }),
    );
    const { io, log } = scriptedIO();
    await provider(runner).setup(io, opts({ yes: true }));
    expect(calls).toContain("uv tool install ingatan");
    expect(log.confirms).toEqual([]);
  });

  test("missing command asks once (default yes) and installs on yes", async () => {
    let installed = false;
    const { runner, calls } = fakeRunner(
      baseTable({
        "ingatan --version": () => (installed ? { stdout: "ingatan 0.2.0" } : undefined),
        "uv --version": { stdout: "uv 0.5.0" },
        "uv tool install ingatan": () => ((installed = true), {}),
      }),
    );
    const { io, log } = scriptedIO({ confirms: [true, true] });
    await provider(runner).setup(io, opts());
    expect(log.confirms[0]).toContain("Install it now");
    expect(calls).toContain("uv tool install ingatan");
  });

  test("missing command and a 'no' answer throws without installing", async () => {
    const { runner, calls } = fakeRunner(baseTable({ "ingatan --version": () => undefined, "uv --version": { stdout: "uv" } }));
    const { io } = scriptedIO({ confirms: [false] });
    await expect(provider(runner).setup(io, opts())).rejects.toThrow(/not found and was not installed/);
    expect(calls.some((c) => c.startsWith("uv tool"))).toBe(false);
  });

  test("uv missing explains and throws", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan --version": () => undefined }));
    const { io, log } = scriptedIO();
    await expect(provider(runner).setup(io, opts({ yes: true }))).rejects.toThrow(/uv was not found/);
    expect(log.info.join("\n")).toContain("uv");
  });

  test("too old version asks, then upgrades", async () => {
    let upgraded = false;
    const { runner, calls } = fakeRunner(
      baseTable({
        "ingatan --version": () => ({ stdout: upgraded ? "ingatan 0.2.0" : "ingatan 0.1.5" }),
        "uv --version": { stdout: "uv" },
        "uv tool upgrade ingatan": () => ((upgraded = true), {}),
      }),
    );
    const { io, log } = scriptedIO({ confirms: [true, true] });
    await provider(runner).setup(io, opts());
    expect(log.confirms[0]).toContain("older");
    expect(calls).toContain("uv tool upgrade ingatan");
  });

  test("too old version and a 'no' answer throws", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan --version": { stdout: "ingatan 0.1.5" } }));
    const { io } = scriptedIO({ confirms: [false] });
    await expect(provider(runner).setup(io, opts())).rejects.toThrow(/older than the required 0\.2\.0/);
  });
});

describe("ingatan setup: identity", () => {
  test("resolved business accepted: no project file is created", async () => {
    const { runner, calls } = fakeRunner(baseTable());
    const { io, log } = scriptedIO({ confirms: [true] });
    await provider(runner).setup(io, opts());
    expect(log.confirms[0]).toContain("acme");
    expect(log.inputs).toEqual([]);
    expect(calls.some((c) => c.startsWith("ingatan setup"))).toBe(false);
    expect(calls).toContain("ingatan doctor");
  });

  test("--yes accepts a resolved business without asking", async () => {
    const { runner, calls } = fakeRunner(baseTable());
    const { io, log } = scriptedIO();
    await provider(runner).setup(io, opts({ yes: true }));
    expect(log.confirms).toEqual([]);
    expect(calls.some((c) => c.startsWith("ingatan setup"))).toBe(false);
  });

  test("rejected: asks business and agent, warns, runs setup", async () => {
    const { runner, calls } = fakeRunner(baseTable());
    const { io, log } = scriptedIO({ confirms: [false], inputs: ["shop", "helper"] });
    await provider(runner).setup(io, opts());
    expect(log.inputs).toHaveLength(2);
    expect(log.info.join("\n")).toContain(".ingatan.toml");
    expect(calls).toContain("ingatan setup --client none --business shop --agent helper --no-semantic");
  });

  test("unresolved: business from options, agent defaults to karsa, semantic is opt-in", async () => {
    const { runner, calls } = fakeRunner(baseTable({ [PROBE]: unresolved }));
    const { io } = scriptedIO({ inputs: [""] });
    await provider(runner).setup(io, opts({ options: { business: "shop", semantic: true } }));
    expect(calls).toContain("ingatan setup --client none --business shop --agent karsa --semantic");
  });

  test("unresolved with --yes and --business needs no questions", async () => {
    const { runner, calls } = fakeRunner(baseTable({ [PROBE]: unresolved }));
    const { io, log } = scriptedIO();
    await provider(runner).setup(io, opts({ yes: true, options: { business: "shop" } }));
    expect(log.inputs).toEqual([]);
    expect(calls).toContain("ingatan setup --client none --business shop --agent karsa --no-semantic");
  });

  test("unresolved with --yes and no business is a clear error and runs nothing", async () => {
    const { runner, calls } = fakeRunner(baseTable({ [PROBE]: unresolved }));
    const { io } = scriptedIO();
    await expect(provider(runner).setup(io, opts({ yes: true }))).rejects.toThrow(/--business/);
    expect(calls.some((c) => c.startsWith("ingatan setup"))).toBe(false);
  });

  test("an empty business answer is an error", async () => {
    const { runner } = fakeRunner(baseTable({ [PROBE]: unresolved }));
    const { io } = scriptedIO({ inputs: ["  "] });
    await expect(provider(runner).setup(io, opts())).rejects.toThrow(/business name is required/);
  });
});

describe("ingatan setup: doctor and smoke test", () => {
  test("doctor exit code 1 fails", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan doctor": { code: 1, stdout: "[FAIL] database b: missing\n" } }));
    const { io, log } = scriptedIO();
    await expect(provider(runner).setup(io, opts({ yes: true }))).rejects.toThrow(/doctor reported problems/);
    expect(log.info.join("\n")).toContain("[fail] database b: missing");
  });

  test("smoke test requires recall and remember", async () => {
    const { runner } = fakeRunner(baseTable());
    const noRemember = async (): Promise<McpConnection> => ({
      tools: [{ name: "recall", description: "", inputSchema: {} }],
      callTool: async () => ({ texts: [], isError: false }),
      close: async () => {},
    });
    const { io } = scriptedIO();
    await expect(provider(runner, noRemember).setup(io, opts({ yes: true }))).rejects.toThrow(/remember/);
  });

  test("smoke test connection failure is reported", async () => {
    const { runner } = fakeRunner(baseTable());
    const { io } = scriptedIO();
    const failing = async (): Promise<McpConnection> => {
      throw new Error("no handshake");
    };
    await expect(provider(runner, failing).setup(io, opts({ yes: true }))).rejects.toThrow(/smoke test failed: no handshake/);
  });
});

describe("ingatan setup: degraded capture", () => {
  test("missing episode capture is a warning through io.info, not a failure", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan episode capture --help": { code: 2 } }));
    const { io, log } = scriptedIO();
    await provider(runner).setup(io, opts({ yes: true }));
    expect(log.info.join("\n")).toContain("[warn] episode capture");
  });

  test("a plain-text probe that does not match the header counts as unresolved", async () => {
    const { runner, calls } = fakeRunner(baseTable({ [PROBE]: { stdout: "something else\n" } }));
    const { io } = scriptedIO({ inputs: ["shop", ""] });
    await provider(runner).setup(io, opts());
    expect(calls).toContain("ingatan setup --client none --business shop --agent karsa --no-semantic");
  });
});

describe("ingatan doctor()", () => {
  test("episode capture missing gives a warn check", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan episode capture --help": { code: 2 } }));
    const checks = await createIngatanProvider({}, { runner, connect: okConnect, cwd: "/proj" }).doctor();
    expect(checks.find((c) => c.name === "episode capture")?.status).toBe("warn");
    expect(checks.some((c) => c.status === "fail")).toBe(false);
  });

  test("maps command, doctor lines and handshake", async () => {
    const { runner } = fakeRunner(baseTable());
    const checks = await createIngatanProvider({}, { runner, connect: okConnect, cwd: "/proj" }).doctor();
    expect(checks.map((c) => c.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "warn"]);
    expect(checks.at(-3)).toMatchObject({ name: "episode capture", status: "pass" });
    expect(checks[0]!.name).toBe("ingatan command");
    expect(checks.at(-2)!.name).toBe("memory server");
    expect(checks.at(-1)).toMatchObject({ name: "consolidate", status: "warn" }); // fake server offers no consolidate
  });

  test("missing command: one fail, the rest skipped", async () => {
    const { runner } = fakeRunner({});
    const checks = await createIngatanProvider({}, { runner, connect: okConnect, cwd: "/p" }).doctor();
    expect(checks.map((c) => c.status)).toEqual(["fail", "skip", "skip", "skip", "skip"]);
    expect(checks.at(-1)?.name).toBe("consolidate");
  });

  test("failing doctor and handshake are reported", async () => {
    const { runner } = fakeRunner(baseTable({ "ingatan doctor": { code: 1, stdout: "[FAIL] database x: bad\n" } }));
    const failing = async (): Promise<McpConnection> => {
      throw new Error("down");
    };
    const checks = await createIngatanProvider({}, { runner, connect: failing, cwd: "/p" }).doctor();
    expect(checks.some((c) => c.name.includes("database x") && c.status === "fail")).toBe(true);
    expect(checks.at(-2)).toEqual({ name: "memory server", status: "fail", detail: "down" });
    expect(checks.at(-1)).toEqual({ name: "consolidate", status: "skip", detail: "memory server unreachable" });
  });
});
