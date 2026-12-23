// `karsa update`: an install that failed is tried again, and untracked files do not block it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdate, type ExecFn } from "../../src/cli/commands/update";

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "karsa-update-"));
  await mkdir(join(repo, ".git"));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

/** A clone whose HEAD moves on the first pull and whose installs fail `failures` times. */
function fakeClone(failures: number, shimStatus = 0) {
  const installs: string[] = [];
  const shims: string[] = [];
  const statusArgs: string[][] = [];
  let head = "aaaaaaa";
  const exec: ExecFn = (cmd, args) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    // Real git answers `--abbrev-ref` with the branch name, not a hash: update only runs on main.
    if (args[0] === "rev-parse") return ok(args.includes("--abbrev-ref") ? "main\n" : `${head}\n`);
    if (args[0] === "status") {
      statusArgs.push(args);
      return ok();
    }
    if (args[0] === "pull") {
      head = "bbbbbbb";
      return ok();
    }
    if (args.includes("--shim-only") || args.includes("-ShimOnly")) {
      shims.push(`${cmd} ${args.join(" ")}`);
      return shimStatus === 0 ? ok("Created wrapper shim at /x/karsa\n") : { status: shimStatus, stdout: "", stderr: "boom: no shell" };
    }
    if (args[0] === "install") {
      installs.push(`${cmd} ${args.join(" ")}`);
      return installs.length <= failures ? { status: 1, stdout: "", stderr: "network down" } : ok();
    }
    return ok();
  };
  return { exec, installs, statusArgs, shims };
}

async function update(exec: ExecFn, more: { platform?: string; staleLauncher?: boolean } = {}) {
  const out: string[] = [];
  const code = await runUpdate({ repoRoot: repo, bunPath: "bun", platform: "linux", ...more, exec, stdout: (l) => out.push(l), stderr: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

describe("karsa update", () => {
  test("a failed install exits non-zero and runs again next time, until it succeeds", async () => {
    const clone = fakeClone(1);
    expect((await update(clone.exec)).code).toBe(1);
    const second = await update(clone.exec);
    expect(second.code).toBe(0);
    expect(second.out).toContain("did not finish");
    expect(clone.installs).toEqual(Array(2).fill("bun install --production --frozen-lockfile"));
    const third = await update(clone.exec);
    expect(third.out).toContain("Already up to date");
    expect(clone.installs).toHaveLength(2);
  });

  test.each(["feature/x", "HEAD"])("on branch %s it stops without pulling (F1-21)", async (branch) => {
    const calls: string[] = [];
    const exec: ExecFn = (_cmd, args) => {
      calls.push(args[0]!);
      const stdout = args.includes("--abbrev-ref") ? `${branch}\n` : args[0] === "rev-parse" ? "aaaaaaa\n" : "";
      return { status: 0, stdout, stderr: "" };
    };
    await expect(update(exec)).rejects.toThrow(/not "main".*git checkout main/s);
    expect(calls).not.toContain("pull");
    expect(calls).not.toContain("install");
  });

  test("untracked files are not counted, and the dev dependencies are mentioned", async () => {
    const clone = fakeClone(0);
    const run = await update(clone.exec);
    expect(clone.statusArgs[0]).toContain("--untracked-files=no");
    expect(run.out).toContain("run `bun install` in");
  });

  test("after a pull and install the launcher is rewritten, with the OS's own installer", async () => {
    const posix = fakeClone(0);
    expect((await update(posix.exec)).out).toContain("Created wrapper shim");
    expect(posix.shims).toEqual(["sh scripts/install.sh --shim-only"]);

    const windows = fakeClone(0);
    await update(windows.exec, { platform: "win32" });
    expect(windows.shims).toEqual(["powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\install.ps1 -ShimOnly"]);
  });

  test("a launcher that cannot be rewritten is said, with the command to run, and update still succeeds", async () => {
    const run = await update(fakeClone(0, 1).exec);
    expect(run.code).toBe(0);
    expect(run.out).toContain("boom: no shell");
    expect(run.out).toContain(`sh '${join(repo, "scripts", "install.sh")}' --shim-only`);
    expect(run.out).toContain("Done.");
    const windows = await update(fakeClone(0, 1).exec, { platform: "win32" });
    expect(windows.out).toContain(`powershell -NoProfile -ExecutionPolicy Bypass -File "${repo}\\scripts\\install.ps1" -ShimOnly`);
  });

  test("a failed install leaves the launcher alone", async () => {
    const clone = fakeClone(1);
    await update(clone.exec);
    expect(clone.shims).toEqual([]);
  });

  test("with nothing new, only a launcher that was started without the flags is rewritten", async () => {
    const clone = fakeClone(0);
    await update(clone.exec);
    clone.shims.length = 0;
    expect((await update(clone.exec)).out).toContain("Already up to date");
    expect(clone.shims).toEqual([]);
    await update(clone.exec, { staleLauncher: true });
    expect(clone.shims).toEqual(["sh scripts/install.sh --shim-only"]);
  });
});
