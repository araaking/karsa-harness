import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli, VERSION } from "../../src/cli";
import { makeHarness, makeSandbox, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

describe("runCli: version and help", () => {
  test("--version prints the package version", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["--version"], h.deps)).toBe(0);
    expect(h.out.text()).toBe(`karsa ${VERSION}\n`);
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(h.err.text()).toBe("");
  });

  test("--help and no arguments list the commands", async () => {
    for (const argv of [["--help"], ["-h"], [], ["help"]]) {
      const h = makeHarness(sb);
      expect(await runCli(argv, h.deps)).toBe(0);
      for (const word of ["setup", "doctor", "chat", "run", "--version"]) expect(h.out.text()).toContain(word);
    }
  });

  test("each command has --help that exits 0 and touches nothing", async () => {
    const expected: Record<string, string[]> = {
      setup: ["--memory", "--yes", "--business", "--agent", "--semantic", "--provider", "--model", "--base-url", "--key-env"],
      doctor: ["[pass|warn|FAIL|skip]"],
      chat: ["--allow", "--allow-all", "--model", "/exit"],
      run: ["-p, --prompt", "--json", "--allow", "--allow-all", "--model"],
    };
    for (const [cmd, words] of Object.entries(expected)) {
      const h = makeHarness(sb);
      expect(await runCli([cmd, "--help"], h.deps)).toBe(0);
      for (const w of words) expect(h.out.text()).toContain(w);
      expect(h.err.text()).toBe("");
      const viaHelp = makeHarness(sb);
      expect(await runCli(["help", cmd], viaHelp.deps)).toBe(0);
      expect(viaHelp.out.text()).toBe(h.out.text());
    }
    // None of that needed a config or created one.
    expect(await Bun.file(`${sb.home}/config.toml`).exists()).toBe(false);
  });

  test("an unknown command is a usage error", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["frobnicate"], h.deps)).toBe(2);
    expect(h.err.text()).toContain('unknown command "frobnicate"');
    expect(h.out.text()).toBe("");
  });

  test("an unknown flag points at the command's help", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["doctor", "--bogus"], h.deps)).toBe(2);
    expect(h.err.text()).toContain("karsa doctor --help");
  });

  test("prototype names are not commands", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["constructor"], h.deps)).toBe(2);
    expect(await runCli(["toString"], h.deps)).toBe(2);
  });
});
