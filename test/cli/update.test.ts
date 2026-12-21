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
function fakeClone(failures: number) {
  const installs: string[] = [];
  const statusArgs: string[][] = [];
  let head = "aaaaaaa";
  const exec: ExecFn = (cmd, args) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "rev-parse") return ok(`${head}\n`);
    if (args[0] === "status") {
      statusArgs.push(args);
      return ok();
    }
    if (args[0] === "pull") {
      head = "bbbbbbb";
      return ok();
    }
    if (args[0] === "install") {
      installs.push(`${cmd} ${args.join(" ")}`);
      return installs.length <= failures ? { status: 1, stdout: "", stderr: "network down" } : ok();
    }
    return ok();
  };
  return { exec, installs, statusArgs };
}

async function update(exec: ExecFn) {
  const out: string[] = [];
  const code = await runUpdate({ repoRoot: repo, bunPath: "bun", exec, stdout: (l) => out.push(l), stderr: (l) => out.push(l) });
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

  test("untracked files are not counted, and the dev dependencies are mentioned", async () => {
    const clone = fakeClone(0);
    const run = await update(clone.exec);
    expect(clone.statusArgs[0]).toContain("--untracked-files=no");
    expect(run.out).toContain("run `bun install` in");
  });
});
