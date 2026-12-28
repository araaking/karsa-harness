// F2-09 AC1: the sandbox argv, and what `auto` / `require` do without a sandbox. bubblewrap is not
// needed: nothing here claims that a command was isolated.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { detectSandbox, isolateNetwork, wrapCommand, type SandboxPolicy } from "../../src/shared/sandbox";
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
    expect(after(argv, "--tmpfs")).toEqual(["/tmp", realpathSync(secret)]);
    expect(argv.join(" ")).toContain(`--ro-bind /dev/null ${realpathSync(file)}`);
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
    expect(after(argv, "--tmpfs")).toEqual(["/tmp", realpathSync(real)]);
  });

  test("network-only isolation", () => {
    const argv = isolateNetwork("bwrap", ["bash", "-c", "true"]);
    expect(argv).toContain("--unshare-net");
    expect(argv.join(" ")).toContain("--dev-bind / /");
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "bash", "-c", "true"]);
    const seatbelt = isolateNetwork("seatbelt", ["true"]);
    expect(seatbelt.join(" ")).toContain("(deny network*)");
    if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
      expect(seatbelt[0]).toBe("/usr/bin/sandbox-exec");
    }
  });

  test("detection needs the launcher on PATH", async () => {
    const fake = await makeFakeBwrap(sb.root);
    expect(detectSandbox("linux", fake.bin)).toBe("bwrap");
    expect(detectSandbox("linux", sb.cwd)).toBeUndefined();
    expect(detectSandbox("win32", fake.bin)).toBeUndefined();
  });
});

// Session tests below exercise fake `bwrap` and missing-launcher behavior via PATH, which cannot hide /usr/bin/sandbox-exec on macOS.
describe.skipIf(process.platform !== "linux")("[sandbox] mode in a session", () => {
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

  describe("the memory home is hidden like the Karsa home", () => {
    const folder = async (...parts: string[]) => {
      const dir = join(sb.root, ...parts);
      await mkdir(dir, { recursive: true });
      return realpathSync(dir);
    };
    /** The folders a session's bash masks, with `INGATAN_HOME` as given in the environment. */
    const masks = async (home: string | undefined, extra = "") => {
      const fake = await makeFakeBwrap(sb.root);
      await writeTestConfig(sb, { extra: `${extra}[sandbox]\nmode = "auto"\n` });
      const h = makeHarness(sb, { turns: turns(), env: { PATH: `${fake.bin}:${process.env.PATH}`, INGATAN_HOME: home } });
      expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
      return (await fake.calls()).trim().split("\n").at(-1)!;
    };

    test("the one the environment names, and the default one", async () => {
      const named = await folder("mem-env");
      const fallback = await folder("no-real-home", ".ingatan");
      const argv = await masks(named);
      expect(argv).toContain(`--tmpfs ${named}`);
      expect(argv).toContain(`--tmpfs ${fallback}`);
      expect(argv).toContain(`--tmpfs ${realpathSync(sb.home)}`);
    });

    test("the default one alone when nothing names another", async () => {
      const fallback = await folder("no-real-home", ".ingatan");
      expect(await masks(undefined)).toContain(`--tmpfs ${fallback}`);
    });

    test("the one [memory.ingatan] env sets, which wins over the environment", async () => {
      const configured = await folder("mem-config");
      const ignored = await folder("mem-env");
      const argv = await masks(ignored, `[memory.ingatan]\nenv = { INGATAN_HOME = "${configured}" }\n`);
      expect(argv).toContain(`--tmpfs ${configured}`);
      expect(argv).not.toContain(`--tmpfs ${ignored}`);
    });

    test("a ~ or relative value is read as the memory server reads it", async () => {
      const tilde = await folder("no-real-home", "mem-tilde");
      expect(await masks("~/mem-tilde")).toContain(`--tmpfs ${tilde}`);
      const relative = await folder("proj-mem");
      expect(await masks(join("..", "proj-mem"))).toContain(`--tmpfs ${relative}`);
    });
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

// F2-09 AC2: the real thing, on machines that have bubblewrap. Everything above only checks the argv.
describe.skipIf(Bun.which("bwrap") === null)("real bwrap isolation", () => {
  const spawn = async (argv: string[]) => {
    const child = Bun.spawn(argv, { cwd: sb.cwd, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, err };
  };
  const boxed = (script: string, policy: Partial<SandboxPolicy> = {}) =>
    spawn(wrapCommand("bwrap", ["bash", "-c", script], { writable: [sb.cwd], masked: [], network: false, ...policy }));

  test("only the writable folders can be changed", async () => {
    const outside = join(sb.root, "outside.txt");
    await writeFile(outside, "host\n");
    const r = await boxed(`echo in > in.txt; echo changed > '${outside}'; echo new > '${outside}.new'; true`);
    expect([r.code, r.err.includes("bwrap:")]).toEqual([0, false]);
    expect(await readFile(join(sb.cwd, "in.txt"), "utf8")).toBe("in\n");
    expect(await readFile(outside, "utf8")).toBe("host\n");
    expect(existsSync(`${outside}.new`)).toBe(false);
  });

  test("masked folders and files show nothing; a reopened folder inside one works", async () => {
    const hidden = join(sb.root, "hidden");
    const file = join(sb.root, "hidden-file");
    const reopened = join(hidden, "worktree");
    await mkdir(reopened, { recursive: true });
    await writeFile(join(hidden, "key"), "s3cret-in-folder");
    await writeFile(file, "s3cret-in-file");
    await writeFile(join(reopened, "w.txt"), "visible");
    const r = await boxed(`cat '${hidden}/key' '${file}' '${reopened}/w.txt' 2>/dev/null; echo more >> '${reopened}/w.txt'`, {
      masked: [hidden, file],
      writable: [sb.cwd, reopened],
      reopen: [reopened],
    });
    expect(r.out).toBe("visible");
    expect(await readFile(join(reopened, "w.txt"), "utf8")).toBe("visiblemore\n");
  });

  test("network = false and a network stop cut the network", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      const connect = `exec 3<>/dev/tcp/127.0.0.1/${server.port}`;
      expect((await boxed(connect, { network: true })).code).toBe(0);
      expect((await boxed(connect)).code).not.toBe(0);
      expect((await spawn(isolateNetwork("bwrap", ["bash", "-c", connect]))).code).not.toBe(0);
      expect((await spawn(isolateNetwork("bwrap", ["bash", "-c", "true"]))).code).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
