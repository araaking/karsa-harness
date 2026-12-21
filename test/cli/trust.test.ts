import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { loadTrustedFolders } from "../../src/config";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

describe("karsa trust", () => {
  test("trusts the git root of this folder, lists it, and revokes it", async () => {
    await mkdir(join(sb.cwd, ".git"), { recursive: true });
    await mkdir(join(sb.cwd, "sub"), { recursive: true });
    const run = async (...args: string[]) => {
      const h = makeHarness(sb);
      h.deps.cwd = join(sb.cwd, "sub");
      return { code: await runCli(["trust", ...args], h.deps), out: h.out.text() };
    };
    expect((await run("--list")).out).toBe("No trusted folders yet.\n");
    expect((await run()).code).toBe(0);
    const root = await realpath(sb.cwd);
    expect([...loadTrustedFolders(sb.home)]).toEqual([root]);
    expect((await run("--list")).out).toBe(`${root}\n`);
    expect((await run("--revoke")).code).toBe(0);
    expect([...loadTrustedFolders(sb.home)]).toEqual([]);
  });

  test("refuses a folder that does not exist, and --list with a folder", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["trust", "nope"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("does not exist");
    expect(await runCli(["trust", "--list", "x"], h.deps)).toBe(2);
    expect(loadTrustedFolders(sb.home).size).toBe(0);
  });
});

describe("serve and update through runCli", () => {
  test("serve starts on a free port and stops on an interrupt", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb);
    const running = runCli(["serve", "--port", "0"], h.deps);
    await waitFor(() => h.out.text().includes("Karsa web UI at http://127.0.0.1:"), "the server address");
    h.interrupt();
    expect(await running).toBe(130);
  });

  test("serve rejects a bad port and needs a config", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["serve", "--port", "x"], h.deps)).toBe(2);
    expect(await runCli(["serve"], h.deps)).toBe(1);
  });

  // Only help and a bad flag: a real update runs git in Karsa's own checkout.
  test("update is routed to its command", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["update", "--help"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Usage: karsa update");
    expect(await runCli(["update", "--nope"], h.deps)).toBe(2);
  });
});
