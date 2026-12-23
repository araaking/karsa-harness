// `karsa estop`: emergency stop switch (F2-09 / E5.9).
// `resume` requires an interactive TTY so an agent running via bash cannot lift its own stop.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { resolveHome } from "../../config";
import { CliError, type CliDeps } from "../deps";
import { clearEstopState, readEstopState, writeEstopState } from "../store/estop-store";

export const ESTOP_HELP = `Usage: karsa estop [options]
       karsa estop status
       karsa estop resume

Halts running and future Karsa tool calls.

Options:
      --network       Block outbound network/web tools only
      --tool <name>   Freeze a specific tool (repeatable)
      --reason <text> Note explaining why stop was engaged
  -h, --help          Show this help
`;

export async function estopCommand(args: string[], deps: CliDeps): Promise<number> {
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
    return 0;
  }

  if (sub === "resume") {
    if (deps.stdin.isTTY !== true) {
      throw new CliError("Refusing `karsa estop resume` without an interactive terminal (agents may not clear emergency stop).", 1);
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
      ? "Emergency stop engaged (ALL tool calls halted).\n"
      : `Emergency stop updated: network=${next.network}, tools=[${next.tools.join(", ")}].\n`,
  );
  return 0;
}
