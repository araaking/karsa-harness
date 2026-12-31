import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli, VERSION } from "../../src/cli";
import { CHAT_HELP } from "../../src/cli/frontends/chat/chat-help";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";

/** A preload that makes loading the chat module fail. */
const CHAT_TRAP = String.raw`Bun.plugin({
  name: "chat-trap",
  setup(build) {
    build.onLoad({ filter: /[\\/]frontends[\\/]chat[\\/]chat\.ts$/ }, () => ({
      contents: 'throw new Error("the chat was loaded");',
      loader: "ts",
    }));
  },
});
`;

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

  test("alone on a terminal it starts the chat; with either end piped it prints the help", async () => {
    for (const [inTty, outTty] of [[true, false], [false, true], [false, false]] as const) {
      const h = makeHarness(sb);
      Object.assign(h.deps.stdin, { isTTY: inTty });
      h.deps.stdout.isTTY = outTty;
      expect(await runCli([], h.deps)).toBe(0);
      expect(h.out.text()).toContain("Usage: karsa");
    }
    await writeTestConfig(sb);
    const tty = fakeTty();
    const chat = makeHarness(sb, { stdin: tty.stdin });
    chat.deps.stdout = tty.stdout;
    const done = runCli([], chat.deps);
    await waitFor(() => tty.text().includes("sess0001"), "the open chat");
    tty.stdin.write("/exit\r");
    expect(await done, chat.err.text()).toBe(0);
    expect(tty.text()).toContain("Karsa Chat");
    expect(tty.text()).not.toContain("Usage: karsa");

    for (const argv of [["--help"], ["-h"], ["help"]]) {
      const h = makeHarness(sb);
      Object.assign(h.deps.stdin, { isTTY: true });
      h.deps.stdout.isTTY = true;
      expect(await runCli(argv, h.deps)).toBe(0);
      expect(h.out.text()).toContain("Usage: karsa");
    }
  });

  test("the help says that karsa alone starts the chat", async () => {
    const h = makeHarness(sb);
    await runCli(["--help"], h.deps);
    expect(h.out.text()).toMatch(/`karsa` alone.*chat/);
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

  test("chat --help, chat -h and help chat show the help without loading the chat", async () => {
    // A process of its own: this one loaded the chat long ago. There the chat module only throws.
    const trap = join(sb.root, "trap.ts");
    await writeFile(trap, CHAT_TRAP);
    const main = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    const run = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, "--no-env-file", "--preload", trap, main, ...args], {
        cwd: sb.cwd,
        env: { ...process.env, HOME: sb.root, USERPROFILE: sb.root, KARSA_HOME: sb.home, INGATAN_HOME: join(sb.root, "ingatan") },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    };
    for (const args of [["chat", "--help"], ["chat", "-h"], ["help", "chat"]]) {
      const got = await run(...args);
      expect([got.code, got.stdout], got.stderr).toEqual([0, CHAT_HELP]);
    }
    // The trap works: with anything beside --help the command itself is loaded.
    const loaded = await run("chat", "--help", "--list");
    expect(loaded.code).toBe(1);
    expect(loaded.stderr).toContain("the chat was loaded");
  }, 20_000);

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
