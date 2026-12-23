// F2-09 AC1: the sandbox argv, and what `auto` / `require` do without a sandbox. bubblewrap is not
// needed: nothing here claims that a command was isolated.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { detectSandbox, isolateNetwork, wrapCommand } from "../../src/shared/sandbox";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "../cli/helpers";
import { makeFakeBwrap } from "../support/fake-bwrap";
import { textReply, toolCallTurn } from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

/** The values after every `flag` in an argv. */
const after = (argv: string[], flag: string): string[] => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]!] : []));

describe("bwrap argv", () => {
  test("read-only root, writable folders, masks, network, PID namespace", async () => {
    const secret = join(sb.root, "secret-folder");
    const file = join(sb.root, "secret-file");
    await mkdir(secret);
    await writeFile(file, "x");
    const argv = wrapCommand("bwrap", ["bash", "-c", "true"], { writable: [sb.cwd], masked: [secret, file], network: false });
    expect(argv[0]).toBe("bwrap");
    expect(argv.join(" ")).toContain("--ro-bind / /");
    expect(argv).toContain("--unshare-net");
    expect(argv).toContain("--unshare-pid");
    expect(argv).toContain("--die-with-parent");
    expect(after(argv, "--bind")).toEqual([sb.cwd]);
    expect(after(argv, "--tmpfs")).toEqual(["/tmp", secret]);
    expect(argv.join(" ")).toContain(`--ro-bind /dev/null ${file}`);
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "bash", "-c", "true"]);
    expect(wrapCommand("bwrap", ["x"], { writable: [], masked: [], network: true })).not.toContain("--unshare-net");
  });

  test("paths that do not exist are left out (a tmpfs cannot be made on a read-only root)", () => {
    const gone = join(sb.root, "no-real-home", ".aws");
    const argv = wrapCommand("bwrap", ["true"], { writable: [sb.cwd, join(sb.root, "typo")], masked: [gone], network: true });
    expect(argv.join(" ")).not.toContain(".aws");
    expect(argv.join(" ")).not.toContain("typo");
    expect(after(argv, "--tmpfs")).toEqual(["/tmp"]);
  });

  test("a masked folder that is a link is masked where it really is", async () => {
    const real = join(sb.root, "real-ssh");
    await mkdir(real);
    await symlink(real, join(sb.root, ".ssh"));
    const argv = wrapCommand("bwrap", ["true"], { writable: [], masked: [join(sb.root, ".ssh")], network: true });
    expect(after(argv, "--tmpfs")).toEqual(["/tmp", real]);
  });

  test("network-only isolation", () => {
    const argv = isolateNetwork("bwrap", ["bash", "-c", "true"]);
    expect(argv).toContain("--unshare-net");
    expect(argv.join(" ")).toContain("--dev-bind / /");
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "bash", "-c", "true"]);
    expect(isolateNetwork("seatbelt", ["true"]).join(" ")).toContain("(deny network*)");
  });

  test("detection needs the launcher on PATH", async () => {
    const fake = await makeFakeBwrap(sb.root);
    expect(detectSandbox("linux", fake.bin)).toBe("bwrap");
    expect(detectSandbox("linux", sb.cwd)).toBeUndefined();
    expect(detectSandbox("win32", fake.bin)).toBeUndefined();
  });
});

describe("[sandbox] mode in a session", () => {
  const turns = () => [
    toolCallTurn([{ id: "c1", name: "bash", args: { command: "echo one > one.txt" } }]),
    toolCallTurn([{ id: "c2", name: "bash", args: { command: "echo two > two.txt" } }]),
    textReply("done"),
  ];
  const run = async (extra: string, path?: string) => {
    await writeTestConfig(sb, { extra });
    const h = makeHarness(sb, { turns: turns(), env: { PATH: path ?? sb.cwd } });
    const code = await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    return { code, h, results: JSON.stringify(h.llm.requests.at(-1)!.messages.filter((m) => m.role === "tool")) };
  };
  const warnings = (text: string) => text.split("\n").filter((l) => l.includes("OS sandbox"));

  test("auto without a sandbox: one warning, bash runs unsandboxed", async () => {
    const { code, h } = await run('[sandbox]\nmode = "auto"\n');
    expect(code).toBe(0);
    expect(warnings(h.err.text())).toHaveLength(1);
    expect(h.err.text()).toContain("unsandboxed");
    expect(existsSync(join(sb.cwd, "two.txt"))).toBe(true);
  });

  test("require without a sandbox: bash is refused and nothing runs", async () => {
    const { results } = await run('[sandbox]\nmode = "require"\n[bash]\nbackground = true\n');
    expect(results).toContain("OS sandbox required");
    expect(existsSync(join(sb.cwd, "one.txt"))).toBe(false);
  });

  test("auto with a launcher: commands go through it", async () => {
    const fake = await makeFakeBwrap(sb.root);
    const { h } = await run('[sandbox]\nmode = "auto"\n', `${fake.bin}:${process.env.PATH}`);
    expect(warnings(h.err.text())).toHaveLength(0);
    expect(await fake.calls()).toContain("echo two > two.txt");
  });

  test("doctor reports the sandbox state", async () => {
    const fake = await makeFakeBwrap(sb.root);
    const doctor = async (mode: string, path: string) => {
      await writeTestConfig(sb, { extra: `[sandbox]\nmode = "${mode}"\n` });
      const h = makeHarness(sb, { env: { PATH: path } });
      await runCli(["doctor"], h.deps);
      return h.out.text().split("\n").find((l) => l.includes("sandbox:")) ?? "";
    };
    expect(await doctor("auto", sb.cwd)).toMatch(/^\[warn\] sandbox: .*unsandboxed/);
    expect(await doctor("require", sb.cwd)).toMatch(/^\[FAIL\] sandbox: .*refused/);
    expect(await doctor("auto", fake.bin)).toMatch(/^\[pass\] sandbox: .*bwrap/);
    expect(await doctor("off", fake.bin)).toBe("");
  });
});
