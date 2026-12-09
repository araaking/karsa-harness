import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { runCli, type CliRunner } from "../../src/memory/ingatan/cli-runner";
import { connectMcp, type McpConnectOptions } from "../../src/memory/ingatan/mcp";

/**
 * SAFETY: every real `ingatan` call in the tests goes through this file. It refuses to run
 * unless the env it is about to use has INGATAN_HOME pointing at a fresh temp folder, and the
 * working directory is inside that same sandbox. The real ~/.ingatan is never reachable.
 */

export interface Sandbox {
  root: string;
  /** Fresh project folder holding the sandbox `.ingatan.toml`. */
  cwd: string;
  /** Env to pass to every ingatan child: contains INGATAN_HOME. */
  env: Record<string, string>;
  /** Every command line that was run through the guarded runner or connector. */
  commands: string[];
  /** Guarded CLI runner (use as the provider's runner). */
  runner: CliRunner;
  /** Guarded MCP connector (use as the provider's connect). */
  connect: (options: McpConnectOptions) => ReturnType<typeof connectMcp>;
  cleanup(): void;
}

export function ingatanOnPath(): boolean {
  try {
    const r = spawnSync("ingatan", ["--version"], { encoding: "utf8", timeout: 30_000 });
    return r.status === 0 && /ingatan/.test(r.stdout);
  } catch {
    return false;
  }
}

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Throws unless `env` and `cwd` are safe: INGATAN_HOME set, temp, not the real home, cwd inside the sandbox. */
export function assertSandboxEnv(
  env: Record<string, string> | undefined,
  cwd: string | undefined,
  root: string,
): void {
  const home = env?.INGATAN_HOME;
  if (!home) throw new Error("SAFETY: INGATAN_HOME is missing from the env about to be used; refusing to run ingatan");
  if (env?.INGATAN_BUSINESS !== undefined) throw new Error("SAFETY: INGATAN_BUSINESS must never be set");
  const realHome = join(homedir(), ".ingatan");
  if (resolve(home).toLowerCase() === realHome.toLowerCase() || inside(realHome, home)) {
    throw new Error("SAFETY: INGATAN_HOME points at the real ingatan home");
  }
  if (!inside(root, home)) throw new Error(`SAFETY: INGATAN_HOME ${home} is outside the sandbox ${root}`);
  if (!cwd || !inside(root, cwd)) throw new Error(`SAFETY: cwd ${cwd} is outside the sandbox ${root}`);
}

/** Creates the sandbox: temp INGATAN_HOME, temp project folder, `ingatan setup --client none ...` run inside it. */
export async function createSandbox(testName: string, command = "ingatan"): Promise<Sandbox> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-ingatan-sandbox-")));
  const home = join(root, "home");
  const cwd = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const env: Record<string, string> = { INGATAN_HOME: home };
  const commands: string[] = [];

  const runner: CliRunner = (cmd, args, options) => {
    assertSandboxEnv(options.env, options.cwd, root);
    commands.push(`${cmd} ${args.join(" ")}`);
    return runCli(cmd, args, options);
  };
  const connect = (options: McpConnectOptions) => {
    assertSandboxEnv(options.env, options.cwd, root);
    commands.push(`${options.command} ${(options.args ?? ["serve"]).join(" ")}`);
    return connectMcp(options);
  };

  const business = `karsa-${testName.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 30)}`;
  const res = await runner(command, ["setup", "--client", "none", "--business", business, "--agent", "karsa", "--no-semantic"], {
    cwd,
    env,
    timeoutMs: 180_000,
  });
  if (res.code !== 0) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`sandbox setup failed: ${res.stderr || res.stdout}`);
  }
  return {
    root,
    cwd,
    env,
    commands,
    runner,
    connect,
    cleanup() {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
