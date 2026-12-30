import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { commandAvailable } from "../../src/cli/commands/doctor";
import { setPermsWasmDisabledForTest } from "../../src/permissions/perms-wasm";
import { setComputeWasmEnabledForTest } from "../../src/shared/compute-wasm";
import { setSearchWasmTestConfig } from "../../src/shared/search-wasm";
import { KEY_NAME, fakeMemory, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

/** Any file that exists works as the shell: the resolver only checks the path. */
const SHELL = `[bash]\nshell = ${JSON.stringify(process.execPath)}\n`;

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.startsWith("["));
}

describe("karsa doctor", () => {
  test("all pass; memory none is skipped with a note", async () => {
    await writeTestConfig(sb, { extra: `\n${SHELL}` });
    const h = makeHarness(sb);
    const code = await runCli(["doctor"], h.deps);
    expect(code).toBe(0);
    const ls = lines(h.out.text());
    expect(ls[4]).toMatch(
      /^\[pass\] tools: 8 built-in tools, ~\d+ tokens of tool schemas per model call \(skill\/subagent\/memory\/MCP tools extra\)$/,
    );
    expect(ls.filter((l) => !l.startsWith("[pass] tools:"))).toEqual([
      "[pass] bun: Bun 1.2.3",
      `[pass] config: ${sb.home}${sb.home.includes("\\") ? "\\" : "/"}config.toml is valid`,
      `[pass] api key: ${KEY_NAME} is set`,
      `[pass] shell: ${process.execPath}`,
      "[pass] native kernels: search=wasm compute=wasm permissions=wasm",
      "[skip] memory: provider is none; no memory checks",
    ]);
    expect(h.out.text()).toContain("No check failed.");
  });

  test("a kernel on its TypeScript fallback is named `ts` and only warns", async () => {
    await writeTestConfig(sb, { extra: `\n${SHELL}` });
    const cases = [
      {
        detail: "search=ts compute=wasm permissions=wasm",
        off: () => setSearchWasmTestConfig({ forceFallback: true }),
        on: () => setSearchWasmTestConfig({}),
      },
      {
        detail: "search=wasm compute=ts permissions=wasm",
        off: () => setComputeWasmEnabledForTest(false),
        on: () => setComputeWasmEnabledForTest(true),
      },
      {
        detail: "search=wasm compute=wasm permissions=ts",
        off: () => setPermsWasmDisabledForTest(true),
        on: () => setPermsWasmDisabledForTest(false),
      },
    ];
    for (const c of cases) {
      const h = makeHarness(sb);
      c.off();
      try {
        expect(await runCli(["doctor"], h.deps)).toBe(0);
      } finally {
        c.on();
      }
      expect(lines(h.out.text())).toContain(`[warn] native kernels: ${c.detail}`);
    }
  });

  test("the key value is never printed, only the variable name", async () => {
    await writeTestConfig(sb, { extra: `\n${SHELL}` });
    const h = makeHarness(sb);
    await runCli(["doctor"], h.deps);
    expect(h.out.text()).not.toContain("VALUE-that-must-never");
    expect(h.err.text()).toBe("");
  });

  test("an unset key variable FAILs by name and exits 1", async () => {
    await writeTestConfig(sb, { extra: `\n${SHELL}` });
    const h = makeHarness(sb, { env: { [KEY_NAME]: undefined } });
    const code = await runCli(["doctor"], h.deps);
    expect(code).toBe(1);
    expect(lines(h.out.text())).toContain(`[FAIL] api key: ${KEY_NAME} is not set`);
    expect(h.out.text()).toContain("1 check FAILED.");
  });

  test("an empty api_key_env is skipped, not failed", async () => {
    await writeTestConfig(sb, { keyEnv: "", extra: `\n${SHELL}` });
    const h = makeHarness(sb, { env: { [KEY_NAME]: undefined } });
    expect(await runCli(["doctor"], h.deps)).toBe(0);
    expect(lines(h.out.text())).toContain("[skip] api key: llm.api_key_env is empty; no key is sent (local server)");
  });

  test("a missing config FAILs and the dependent checks are skipped", async () => {
    const h = makeHarness(sb);
    const code = await runCli(["doctor"], h.deps);
    expect(code).toBe(1);
    const out = lines(h.out.text());
    expect(out.find((l) => l.startsWith("[FAIL] config:"))).toContain("karsa setup");
    expect(out).toContain("[skip] api key: needs a valid config");
    expect(out).toContain("[skip] memory: needs a valid config");
  });

  test("an invalid config FAILs and names the key", async () => {
    await Bun.write(`${sb.home}/config.toml`, `[llm]\nprovider = "nope"\nmodel = "m"\n`);
    const h = makeHarness(sb);
    expect(await runCli(["doctor"], h.deps)).toBe(1);
    expect(h.out.text()).toMatch(/\[FAIL\] config: .*llm\.provider/);
  });

  test("a shell that does not resolve FAILs", async () => {
    await writeTestConfig(sb, { extra: `\n[bash]\nshell = ${JSON.stringify(`${sb.root}/no/such/bash`)}\n` });
    const h = makeHarness(sb);
    expect(await runCli(["doctor"], h.deps)).toBe(1);
    expect(h.out.text()).toMatch(/\[FAIL\] shell: Configured shell not found/);
  });

  test("the memory provider's own checks are listed; a warn does not fail", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: `\n${SHELL}` });
    const mem = fakeMemory({
      doctorChecks: [
        { name: "server", status: "pass", detail: "found 1.0" },
        { name: "index", status: "warn", detail: "stale" },
        { name: "semantic", status: "skip", detail: "not enabled" },
      ],
    });
    const h = makeHarness(sb, { memory: mem });
    expect(await runCli(["doctor"], h.deps)).toBe(0);
    const out = lines(h.out.text());
    expect(out).toContain("[pass] memory/server: found 1.0");
    expect(out).toContain("[warn] memory/index: stale");
    expect(out).toContain("[skip] memory/semantic: not enabled");
    expect(mem.calls.doctor).toBe(1);
  });

  test("a failing memory check exits 1", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: `\n${SHELL}` });
    const mem = fakeMemory({ doctorChecks: [{ name: "server", status: "fail", detail: "not installed" }] });
    const h = makeHarness(sb, { memory: mem });
    expect(await runCli(["doctor"], h.deps)).toBe(1);
    expect(lines(h.out.text())).toContain("[FAIL] memory/server: not installed");
  });

  test("a memory provider that throws in doctor FAILs instead of crashing", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: `\n${SHELL}` });
    const mem = fakeMemory();
    mem.provider.doctor = async () => {
      throw new Error("kaboom");
    };
    const h = makeHarness(sb, { memory: mem });
    expect(await runCli(["doctor"], h.deps)).toBe(1);
    expect(lines(h.out.text())).toContain("[FAIL] memory: kaboom");
  });

  test("a provider with no checks is skipped with a note", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: `\n${SHELL}` });
    const mem = fakeMemory({ doctorChecks: [] });
    const h = makeHarness(sb, { memory: mem });
    expect(await runCli(["doctor"], h.deps)).toBe(0);
    expect(lines(h.out.text())).toContain("[skip] memory: provider fake has no checks");
  });

  test("a runtime that is not Bun is a warning", async () => {
    await writeTestConfig(sb, { extra: `\n${SHELL}` });
    const h = makeHarness(sb);
    h.deps.runtimeVersion = undefined;
    expect(await runCli(["doctor"], h.deps)).toBe(0);
    expect(lines(h.out.text())[0]).toMatch(/^\[warn\] bun: /);
  });
});

describe("commandAvailable", () => {
  test("on Windows a bare command is found through PATHEXT", async () => {
    await Bun.write(join(sb.root, "bin", "uvx.cmd"), "");
    const env = { PATH: join(sb.root, "bin"), PATHEXT: ".EXE;.CMD" };
    expect(commandAvailable("uvx", env, "win32")).toBe(true);
    expect(commandAvailable("uvx.cmd", env, "win32")).toBe(true);
    expect(commandAvailable(join(sb.root, "bin", "uvx"), env, "win32")).toBe(true);
    expect(commandAvailable("uvx", { ...env, PATHEXT: ".EXE" }, "win32")).toBe(false);
    expect(commandAvailable("uvx", env, "linux")).toBe(false);
  });
});
