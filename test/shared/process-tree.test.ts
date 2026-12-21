import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { descendantPids, isPidAlive, killGroupNow, terminateTree } from "../../src/shared/process-tree";

const posix = process.platform !== "win32";

async function until(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
}

/** A shell that keeps running and starts `inner` as its child; not a process-group leader. */
async function launcher(inner: string): Promise<{ parent: number; child: number }> {
  const proc = spawn("sh", ["-c", `${inner}; true`], { stdio: "ignore" });
  const parent = proc.pid!;
  let kids: number[] = [];
  expect(await until(async () => (kids = await descendantPids(parent)).length > 0)).toBe(true);
  return { parent, child: kids[0]! };
}

describe.skipIf(!posix)("process tree", () => {
  test("terminateTree ends the child of a launcher that leads no process group", async () => {
    const { parent, child } = await launcher("sleep 60");
    await terminateTree(parent, 500);
    expect(await until(() => !isPidAlive(parent) && !isPidAlive(child))).toBe(true);
  });

  test("a child that ignores SIGTERM is killed after the grace period", async () => {
    const { parent, child } = await launcher(`sh -c 'trap "" TERM; while :; do sleep 0.05; done'`);
    const started = Date.now();
    await terminateTree(parent, 200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(await until(() => !isPidAlive(child))).toBe(true);
  });

  test("killGroupNow ends a detached group, background children included", async () => {
    const proc = spawn("sh", ["-c", "sleep 60 & sleep 60"], { stdio: "ignore", detached: true });
    const pid = proc.pid!;
    let kids: number[] = [];
    expect(await until(async () => (kids = await descendantPids(pid)).length === 2)).toBe(true);
    await killGroupNow(pid);
    expect(await until(() => [pid, ...kids].every((p) => !isPidAlive(p)))).toBe(true);
  });

  test("a pid that is already gone is not an error", async () => {
    const proc = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => proc.once("exit", r));
    await terminateTree(proc.pid!, 50);
    await killGroupNow(proc.pid!);
  });
});
