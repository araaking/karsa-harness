// The e2e helper must refuse to spawn anything that could reach the real ~/.karsa or ~/.ingatan.
// None of these tests spawns a process: they only exercise the checks that run before a spawn.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox } from "../memory/sandbox";
import { assertSafeSpawn, buildEnv, runKarsa, type KarsaRunOptions } from "./karsa-process";

let root: string;
let home: string;
let proj: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-e2e-safety-")));
  home = join(root, "home");
  proj = join(root, "proj");
  mkdirSync(home);
  mkdirSync(proj);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function noneOpts(over: Partial<KarsaRunOptions> = {}): KarsaRunOptions {
  return { karsaHome: home, cwd: proj, memory: "none", ...over };
}

function fakeSandbox(sbRoot: string, ingatanHome: string): Sandbox {
  return { root: sbRoot, cwd: join(sbRoot, "proj"), env: { INGATAN_HOME: ingatanHome } } as unknown as Sandbox;
}

function check(args: string[], opts: KarsaRunOptions): void {
  assertSafeSpawn(args, buildEnv(opts), opts);
}

describe("e2e helper safety", () => {
  test("refuses to run without a KARSA_HOME, or with the real ~/.karsa, or outside the temp folder", async () => {
    await expect(runKarsa(["doctor"], noneOpts({ karsaHome: "" }))).rejects.toThrow(/SAFETY/);
    writeFileSync(join(home, "config.toml"), '[memory]\nprovider = "none"\n');
    expect(() => check(["doctor"], noneOpts({ karsaHome: join(homedir(), ".karsa") }))).toThrow(/SAFETY/);
    expect(() => check(["doctor"], noneOpts({ cwd: homedir() }))).toThrow(/SAFETY.*cwd/);
    expect(() => check(["doctor"], noneOpts())).not.toThrow();
  });

  test("with memory none, the config must say provider none; setup must pass --memory none", () => {
    expect(() => check(["doctor"], noneOpts())).toThrow(/no config/);
    writeFileSync(join(home, "config.toml"), '[llm]\nmodel = "x"\n');
    expect(() => check(["run", "-p", "x"], noneOpts())).toThrow(/provider = "none"/);
    writeFileSync(join(home, "config.toml"), '[memory]\nprovider = "ingatan"\n');
    expect(() => check(["run", "-p", "x"], noneOpts())).toThrow(/provider = "none"/);
    expect(() => check(["setup", "--yes"], noneOpts())).toThrow(/--memory none/);
    expect(() => check(["setup", "--memory", "none", "--yes"], noneOpts())).not.toThrow();
  });

  test("only run, chat, doctor and setup can be started", () => {
    writeFileSync(join(home, "config.toml"), '[memory]\nprovider = "none"\n');
    expect(() => check(["--version"], noneOpts())).toThrow(/only runs/);
    expect(() => check(["bogus"], noneOpts())).toThrow(/only runs/);
  });

  test("INGATAN_BUSINESS is stripped from the inherited env and cannot be passed in", () => {
    const old = process.env.INGATAN_BUSINESS;
    process.env.INGATAN_BUSINESS = "real-business";
    try {
      const env = buildEnv(noneOpts());
      expect(Object.keys(env).some((k) => k.toLowerCase() === "ingatan_business")).toBe(false);
    } finally {
      if (old === undefined) delete process.env.INGATAN_BUSINESS;
      else process.env.INGATAN_BUSINESS = old;
    }
    expect(() => buildEnv(noneOpts({ env: { INGATAN_BUSINESS: "x" } }))).toThrow(/dedicated options/);
    expect(() => buildEnv(noneOpts({ env: { KARSA_HOME: "x" } }))).toThrow(/dedicated options/);
  });

  test("the real provider needs INGATAN_HOME and cwd inside the sandbox", () => {
    const sbRoot = join(root, "sb");
    mkdirSync(join(sbRoot, "home"), { recursive: true });
    mkdirSync(join(sbRoot, "proj"), { recursive: true });
    const good = fakeSandbox(sbRoot, join(sbRoot, "home"));
    const opts: KarsaRunOptions = { karsaHome: home, cwd: join(sbRoot, "proj"), memory: { sandbox: good } };
    expect(() => check(["run", "-p", "x"], opts)).not.toThrow();
    expect(buildEnv(opts).INGATAN_HOME).toBe(join(sbRoot, "home"));

    // cwd outside the sandbox
    expect(() => check(["run", "-p", "x"], { ...opts, cwd: proj })).toThrow(/outside the sandbox/);
    // INGATAN_HOME outside the sandbox
    const bad = fakeSandbox(sbRoot, home);
    expect(() => check(["run", "-p", "x"], { ...opts, memory: { sandbox: bad } })).toThrow(/outside the sandbox/);
    // the real ingatan home
    const real = fakeSandbox(sbRoot, join(homedir(), ".ingatan"));
    expect(() => check(["run", "-p", "x"], { ...opts, memory: { sandbox: real } })).toThrow(/SAFETY/);
    // a final env without INGATAN_HOME
    const env = buildEnv(opts);
    delete env.INGATAN_HOME;
    expect(() => assertSafeSpawn(["run"], env, opts)).toThrow(/INGATAN_HOME is missing/);
  });
});
