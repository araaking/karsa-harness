// Ingatan memory provider entry point wiring pure helpers, setup/doctor, and session runtime.

import type { MemoryProvider, StartContext } from "../types";
import { runCli, type CliRunner } from "./cli-runner";
import { connectMcp, type McpConnection, type McpConnectOptions } from "./mcp";
import { parseSettings, RECALL_TIMEOUT_MS } from "./provider-helpers";
import { startIngatanSession } from "./provider-session";
import { runIngatanDoctor, runIngatanSetup } from "./provider-setup";

export {
  buildGuidance,
  EPISODE_UNSUPPORTED_WARNING,
  hasNewFacts,
  recallArgs,
  REQUIRED_TOOLS,
  TOOL_PREFIX,
} from "./provider-helpers";

/** Test seams; production code uses the defaults. */
export interface IngatanDeps {
  runner?: CliRunner;
  connect?: (options: McpConnectOptions) => Promise<McpConnection>;
  /** Working directory for `doctor()` (it has no context argument). Default `process.cwd()`. */
  cwd?: string;
  /** Receives background problems (for example a failed episode capture). */
  onWarning?: (message: string) => void;
  /** How long a prompt waits for recalled facts. Default 3 s. */
  recallTimeoutMs?: number;
}

export function createIngatanProvider(
  rawSettings: Record<string, unknown> = {},
  deps: IngatanDeps = {},
): MemoryProvider {
  const { command, env, autoRecall, recallBudgetTokens, directiveCapture } = parseSettings(rawSettings);
  const runner = deps.runner ?? runCli;
  const connect = deps.connect ?? connectMcp;
  const recallTimeoutMs = deps.recallTimeoutMs ?? RECALL_TIMEOUT_MS;

  const mcpOptions = (cwd: string, baseEnv?: StartContext["env"]): McpConnectOptions => ({
    command,
    args: ["serve"],
    cwd,
    env,
    ...(baseEnv ? { baseEnv } : {}),
  });

  const setupCtx = { command, env, runner, connect, mcpOptions };
  const sessionCtx = {
    command,
    env,
    autoRecall,
    recallBudgetTokens,
    directiveCapture,
    recallTimeoutMs,
    runner,
    connect,
    mcpOptions,
    ...(deps.onWarning ? { onWarning: deps.onWarning } : {}),
  };

  return {
    name: "ingatan",
    setup: (io, opts) => runIngatanSetup(setupCtx, io, opts),
    doctor: () => runIngatanDoctor(setupCtx, deps.cwd ?? process.cwd()),
    start: (ctx) => startIngatanSession(sessionCtx, ctx),
  };
}
