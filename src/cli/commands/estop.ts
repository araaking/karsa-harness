// `karsa estop`: emergency stop switch (F2-09 / E5.9).
// `resume` requires an interactive TTY outside any shell Karsa started, so an agent running via bash
// cannot lift its own stop. (The gate also denies such commands; only the OS sandbox keeps a program away
// from the state file itself.)

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { resolveHome } from "../../config";
import { AGENT_SHELL_ENV } from "../../shared/env-name";
import { detectSandbox } from "../../shared/sandbox";
import { CliError, type CliDeps } from "../deps";
import { clearEstopState, readEstopState, writeEstopState } from "../store/estop-store";

export const ESTOP_HELP = `Usage: karsa estop [options]
       karsa estop status
       karsa estop resume

Halts running and future Karsa tool calls. Running sessions end their background commands.
\`resume\` works only in your own terminal, never from a shell Karsa started.

Options:
      --network       Stop what reaches the network: web tools, MCP and memory-server tool calls,
                      and skill imports from a URL. bash, verify commands and hooks are cut off
                      from the network where an OS sandbox (bwrap / sandbox-exec) is installed,
                      and not started where not
      --tool <name>   Freeze a specific tool (repeatable)
      --reason <text> Note explaining why stop was engaged
  -h, --help          Show this help
`;

/**
 * Linux: was any process above this one started as a shell of Karsa's? Unsetting the variable in the
 * child, or giving it a pseudo-terminal, does not change what those processes were started with.
 */
function ancestorsInAgentShell(): boolean {
  if (process.platform !== "linux") return false;
  let pid = process.ppid;
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
      if (environ.split("\0").some((entry) => entry.startsWith(`${AGENT_SHELL_ENV}=`))) return true;
    } catch {
      // another user's process (sshd, sudo): look further up
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      return false;
    }
  }
  return false;
}

/** What `--network` does to the programs Karsa starts on this machine, said as it is. */
function bashNetworkNote(deps: CliDeps): string {
  const launcher = detectSandbox((deps.platform ?? process.platform) as NodeJS.Platform, deps.env.PATH ?? "");
  const bash = launcher
    ? `bash commands, verify commands and hooks of running and new sessions are cut off from the network (${launcher}; an ACP client's terminal is refused)`
    : "bash is refused, and verify commands and hooks are not started: no OS sandbox (bubblewrap / sandbox-exec) is installed to cut them off from the network";
  return `${bash}. The MCP server processes themselves are not cut off; run \`karsa estop\` to stop everything.`;
}

export async function estopCommand(
  args: string[],
  deps: CliDeps,
  seams: { ancestorsInAgentShell?: () => boolean } = {},
): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      network: { type: "boolean" },
      tool: { type: "string", multiple: true },
      reason: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(ESTOP_HELP);
    return 0;
  }
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const sub = positionals[0];

  if (sub === "status") {
    const st = readEstopState(home);
    if (!st.all && !st.network && st.tools.length === 0) {
      deps.stdout.write("Emergency stop is OFF.\n");
      return 0;
    }
    deps.stdout.write(
      `Emergency stop is ACTIVE: all=${st.all}, network=${st.network}, tools=[${st.tools.join(", ")}]${st.reason ? ` (${st.reason})` : ""}\n`,
    );
    if (st.network && !st.all) deps.stdout.write(`Network: web tools and MCP tool calls are blocked; ${bashNetworkNote(deps)}\n`);
    return 0;
  }

  if (sub === "resume") {
    if (deps.stdin.isTTY !== true) {
      throw new CliError("Refusing `karsa estop resume` without an interactive terminal (agents may not clear emergency stop).", 1);
    }
    if (deps.env[AGENT_SHELL_ENV] !== undefined || (seams.ancestorsInAgentShell ?? ancestorsInAgentShell)()) {
      throw new CliError("Refusing `karsa estop resume` in a shell that Karsa started (agents may not clear emergency stop). Run it in your own terminal.", 1);
    }
    clearEstopState(home);
    deps.stdout.write("Emergency stop cleared.\n");
    return 0;
  }

  if (sub !== undefined) throw new CliError(`Unknown estop subcommand "${sub}". Run \`karsa estop --help\`.`, 2);
  const current = readEstopState(home);
  const tools = [...new Set([...current.tools, ...(values.tool ?? [])])];
  const scoped = values.network === true || (values.tool !== undefined && values.tool.length > 0);
  const next = {
    all: scoped ? current.all : true,
    network: current.network || values.network === true,
    tools,
    ...(values.reason ? { reason: values.reason } : current.reason ? { reason: current.reason } : {}),
    updatedAt: deps.now(),
  };
  writeEstopState(home, next);
  deps.stdout.write(
    next.all
      ? "Emergency stop engaged (ALL tool calls halted). Running sessions end their background commands and start no verify command or hook.\n"
      : `Emergency stop updated: network=${next.network}, tools=[${next.tools.join(", ")}].\n`,
  );
  if (values.network && !next.all) deps.stdout.write(`Network: web tools and MCP tool calls are blocked; ${bashNetworkNote(deps)}\n`);
  return 0;
}
