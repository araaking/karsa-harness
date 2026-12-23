// Setup, CLI probing, and doctor checks for the ingatan memory provider.

import { errorMessage } from "../../shared/errors";
import type { Check, SetupIO, SetupOptions, StartContext } from "../types";
import { parseBriefIdentity } from "./brief";
import type { CliRunner } from "./cli-runner";
import { judgeDoctor, parseDoctorOutput } from "./doctor";
import type { McpConnection, McpConnectOptions } from "./mcp";
import { EPISODE_UNSUPPORTED_WARNING, REQUIRED_TOOLS, formatDoctorLine } from "./provider-helpers";
import { MIN_VERSION, isVersionSupported, parseVersion } from "./version";

export interface IngatanSetupContext {
  command: string;
  env: Record<string, string>;
  runner: CliRunner;
  connect: (options: McpConnectOptions) => Promise<McpConnection>;
  mcpOptions: (cwd: string, baseEnv?: StartContext["env"]) => McpConnectOptions;
}

/** Runs `<command> --version`; undefined when the command cannot be run. */
async function detect(ctx: IngatanSetupContext, cwd: string): Promise<{ version: string | undefined; raw: string } | undefined> {
  const res = await ctx.runner(ctx.command, ["--version"], { cwd, env: ctx.env, timeoutMs: 60_000 });
  if (res.code !== 0) return undefined;
  const raw = (res.stdout || res.stderr).trim();
  return { version: parseVersion(raw), raw };
}

async function runUv(
  ctx: IngatanSetupContext,
  io: SetupIO,
  opts: SetupOptions,
  args: string[],
  what: string,
): Promise<void> {
  const probe = await ctx.runner("uv", ["--version"], { cwd: opts.cwd, env: ctx.env, timeoutMs: 30_000 });
  if (probe.code !== 0) {
    io.info(
      `uv is needed to ${what} ingatan but it was not found. Install uv first (https://docs.astral.sh/uv/), then run setup again.`,
    );
    throw new Error(`uv was not found, so ingatan cannot be ${what}ed automatically.`);
  }
  io.info(`Running: uv ${args.join(" ")}`);
  const res = await ctx.runner("uv", args, { cwd: opts.cwd, env: ctx.env, timeoutMs: 600_000 });
  if (res.code !== 0) {
    throw new Error(`"uv ${args.join(" ")}" failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
  }
}

async function ensureInstalled(ctx: IngatanSetupContext, io: SetupIO, opts: SetupOptions): Promise<void> {
  let found = await detect(ctx, opts.cwd);
  if (!found) {
    const ok = opts.yes || (await io.confirm("Karsa uses ingatan for memory. Install it now?", true));
    if (!ok) {
      throw new Error(
        `ingatan ("${ctx.command}") was not found and was not installed. Install it with "uv tool install ingatan", or choose --memory none.`,
      );
    }
    await runUv(ctx, io, opts, ["tool", "install", "ingatan"], "install");
    found = await detect(ctx, opts.cwd);
    if (!found) {
      throw new Error(
        `ingatan was installed but "${ctx.command}" still cannot be run. Open a new terminal so PATH is refreshed, then try again.`,
      );
    }
  }
  if (!found.version || !isVersionSupported(found.version)) {
    const shown = found.version ?? found.raw;
    const ok =
      opts.yes ||
      (await io.confirm(`ingatan ${shown} is older than the required ${MIN_VERSION}. Upgrade it now?`, true));
    if (!ok) throw new Error(`ingatan ${shown} is older than the required ${MIN_VERSION}.`);
    await runUv(ctx, io, opts, ["tool", "upgrade", "ingatan"], "upgrade");
    const after = await detect(ctx, opts.cwd);
    if (!after?.version || !isVersionSupported(after.version)) {
      throw new Error(`ingatan is still older than ${MIN_VERSION} after the upgrade (found: ${after?.raw ?? "nothing"}).`);
    }
  }
}

/** Probes the identity ingatan resolves for this folder (plain `brief`, which offers no episodes). */
async function probeIdentity(
  ctx: IngatanSetupContext,
  cwd: string,
): Promise<{ business: string; agent: string } | undefined> {
  const res = await ctx.runner(ctx.command, ["brief", "--budget", "200"], { cwd, env: ctx.env, timeoutMs: 60_000 });
  if (res.code !== 0) return undefined;
  return parseBriefIdentity(res.stdout);
}

/** True when `episode capture` exists in the installed build. Capabilities, not version numbers. */
export async function episodeSupported(
  ctx: Pick<IngatanSetupContext, "command" | "env" | "runner">,
  cwd: string,
  baseEnv?: StartContext["env"],
): Promise<boolean> {
  const res = await ctx.runner(ctx.command, ["episode", "capture", "--help"], {
    cwd,
    env: ctx.env,
    timeoutMs: 60_000,
    ...(baseEnv ? { baseEnv } : {}),
  });
  return res.code === 0;
}

async function runDoctorCli(
  ctx: IngatanSetupContext,
  cwd: string,
): Promise<{ checks: Check[]; code: number | null; raw: string }> {
  const res = await ctx.runner(ctx.command, ["doctor"], { cwd, env: ctx.env, timeoutMs: 120_000 });
  return { checks: parseDoctorOutput(res.stdout), code: res.code, raw: (res.stdout + res.stderr).trim() };
}

async function smokeTest(ctx: IngatanSetupContext, cwd: string): Promise<string[]> {
  const conn = await ctx.connect(ctx.mcpOptions(cwd));
  try {
    const names = conn.tools.map((t) => t.name);
    const missing = REQUIRED_TOOLS.filter((t) => !names.includes(t));
    if (missing.length > 0) throw new Error(`the memory server does not offer: ${missing.join(", ")}`);
    return names;
  } finally {
    await conn.close();
  }
}

export async function runIngatanSetup(ctx: IngatanSetupContext, io: SetupIO, opts: SetupOptions): Promise<void> {
  // 1. command and version
  await ensureInstalled(ctx, io, opts);

  // 2. identity probe
  const identity = await probeIdentity(ctx, opts.cwd);
  let accepted = false;
  if (identity) {
    io.info(`This folder resolves to business "${identity.business}" (agent "${identity.agent}").`);
    accepted = opts.yes || (await io.confirm(`Use business "${identity.business}" for Karsa here?`, true));
  }

  // 3. create a project file when unresolved or rejected
  if (!accepted) {
    const given = opts.options.business;
    let business = typeof given === "string" ? given.trim() : "";
    if (business === "" && opts.yes) {
      throw new Error(
        "This folder has no memory identity yet. With --yes you must also pass --business <name> so setup can create it.",
      );
    }
    io.info(
      "Setup will write a .ingatan.toml file in this folder. Other tools that use ingatan here and do not fix their own agent name will pick up its business and agent. Consider adding .ingatan.toml to .gitignore.",
    );
    if (business === "") business = (await io.input("Business name for this folder")).trim();
    if (business === "") throw new Error("A business name is required to set up memory.");
    const givenAgent = opts.options.agent;
    let agent = typeof givenAgent === "string" && givenAgent.trim() !== "" ? givenAgent.trim() : "karsa";
    if (!opts.yes && !(typeof givenAgent === "string" && givenAgent.trim() !== "")) {
      io.info("The default agent name is only used by OTHER tools that do not fix INGATAN_AGENT; Karsa always uses its own.");
      agent = (await io.input("Default agent name for this folder", "karsa")).trim() || "karsa";
    }
    const semantic = opts.options.semantic === true;
    const args = [
      "setup",
      "--client",
      "none",
      "--business",
      business,
      "--agent",
      agent,
      semantic ? "--semantic" : "--no-semantic",
    ];
    io.info(`Running: ${ctx.command} ${args.join(" ")}`);
    const res = await ctx.runner(ctx.command, args, { cwd: opts.cwd, env: ctx.env, timeoutMs: semantic ? 900_000 : 180_000 });
    if (res.code !== 0) {
      throw new Error(`ingatan setup failed (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`);
    }
  }

  // 4. doctor
  // Only the checks Karsa depends on can block setup (see CRITICAL_DOCTOR_CHECKS); any other FAIL is a warning.
  const doc = await runDoctorCli(ctx, opts.cwd);
  const verdict = judgeDoctor(doc.checks, doc.code, doc.raw);
  for (const c of verdict.checks) io.info(formatDoctorLine(c));
  if (verdict.blocking) throw new Error(verdict.blocking);
  if (verdict.ignored.length > 0) {
    io.info(
      `ingatan doctor reported FAIL for: ${verdict.ignored.join(", ")}. Karsa does not depend on ${verdict.ignored.length === 1 ? "this check" : "these checks"} (it records episodes itself and does not use other tools' hooks), so setup continues. Fix it only if you use ingatan from other tools.`,
    );
  }

  if (!(await episodeSupported(ctx, opts.cwd))) io.info(`[warn] episode capture: ${EPISODE_UNSUPPORTED_WARNING}`);

  // 5. MCP smoke test
  try {
    const names = await smokeTest(ctx, opts.cwd);
    io.info(`Memory server answers with ${names.length} tools.`);
  } catch (e) {
    throw new Error(`The memory server smoke test failed: ${errorMessage(e)}`);
  }
}

export async function runIngatanDoctor(ctx: IngatanSetupContext, cwd: string): Promise<Check[]> {
  const checks: Check[] = [];

  const found = await detect(ctx, cwd);
  if (!found) {
    checks.push({ name: "ingatan command", status: "fail", detail: `"${ctx.command}" was not found or cannot run` });
    checks.push({ name: "ingatan doctor", status: "skip", detail: "command not available" });
    checks.push({ name: "episode capture", status: "skip", detail: "command not available" });
    checks.push({ name: "memory server", status: "skip", detail: "command not available" });
    checks.push({ name: "consolidate", status: "skip", detail: "command not available" });
    return checks;
  }
  if (found.version && isVersionSupported(found.version)) {
    checks.push({ name: "ingatan command", status: "pass", detail: `version ${found.version} (needs ${MIN_VERSION}+)` });
  } else {
    checks.push({
      name: "ingatan command",
      status: "fail",
      detail: `version ${found.version ?? found.raw} is older than ${MIN_VERSION}`,
    });
  }

  const doc = await runDoctorCli(ctx, cwd);
  if (doc.checks.length > 0) {
    // Same split as setup: only checks Karsa depends on are `fail`; the rest of ingatan's FAILs are `warn`.
    const verdict = judgeDoctor(doc.checks, doc.code, doc.raw);
    for (const c of verdict.checks) checks.push({ name: `ingatan doctor: ${c.name}`, status: c.status, detail: c.detail });
    if (doc.code !== 0 && verdict.ignored.length === 0 && !verdict.checks.some((c) => c.status === "fail")) {
      checks.push({ name: "ingatan doctor", status: "fail", detail: `exit code ${doc.code}` });
    }
  } else {
    checks.push({
      name: "ingatan doctor",
      status: doc.code === 0 ? "pass" : "fail",
      detail: doc.code === 0 ? "ok" : `exit code ${doc.code}: ${doc.raw.slice(0, 300)}`,
    });
  }

  const episodes = await episodeSupported(ctx, cwd);
  checks.push({
    name: "episode capture",
    status: episodes ? "pass" : "warn",
    detail: episodes ? "supported" : EPISODE_UNSUPPORTED_WARNING,
  });

  try {
    const names = await smokeTest(ctx, cwd);
    checks.push({ name: "memory server", status: "pass", detail: `handshake ok, ${names.length} tools` });
    checks.push(
      names.includes("consolidate")
        ? { name: "consolidate", status: "pass", detail: "offered; the brief hints when housekeeping is due" }
        : {
            name: "consolidate",
            status: "warn",
            detail: "not offered by this server; enable consolidation in ingatan's own config to turn it on",
          },
    );
  } catch (e) {
    checks.push({ name: "memory server", status: "fail", detail: errorMessage(e) });
    checks.push({ name: "consolidate", status: "skip", detail: "memory server unreachable" });
  }
  return checks;
}
