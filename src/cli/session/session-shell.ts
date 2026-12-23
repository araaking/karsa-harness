// What a session's shell runs under: its process groups, background jobs (F2-06), the OS sandbox and
// the emergency stop (F2-09). A running session notices a stop by itself and ends its background commands.

import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { estopPath, type Config } from "../../config";
import type { ToolCallInfo } from "../../core";
import { reachesEstopState } from "../../permissions";
import { createLiveGroups, liveBashGroups, type LiveGroups } from "../../shared/live-groups";
import { detectSandbox, sandboxInstallHint, type SandboxKind, type SandboxPolicy } from "../../shared/sandbox";
import { createJobManager, type JobManager } from "../../tools";
import type { CliDeps } from "../deps";
import { estopReasonFor, readEstopState } from "../store/estop-store";

const WATCH_MS = 500;
const KILLED_NOTE = "[stopped by the emergency stop]";

export interface SessionShell {
  /** Options of the bash tool. */
  bash: {
    liveGroups: LiveGroups;
    jobManager?: JobManager;
    background?: boolean;
    promoteOnTimeout?: boolean;
    sandbox?: { kind: SandboxKind; policy: SandboxPolicy } | { refused: string };
    estop: () => { halted?: string | undefined; network: boolean };
    netIsolation?: SandboxKind;
  };
  /** The gate's emergency-stop check. */
  checkEstop(call: ToolCallInfo): string | undefined;
  /** Set while ALL is stopped: Karsa then starts no program of its own (verify commands, hooks). */
  halted(): string | undefined;
  close(): Promise<void>;
}

export interface SessionShellOptions {
  config: Pick<Config, "bash" | "sandbox">;
  cwd: string;
  home: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  onWarning: (message: string) => void;
}

export function createSessionShell(opts: SessionShellOptions): SessionShell {
  const { config, cwd, home, deps, onWarning } = opts;
  const platform = (deps.platform ?? process.platform) as NodeJS.Platform;
  // `cmd &` process groups of this session: killed in close() and, via the parent, at process exit.
  const groups = createLiveGroups({ parent: liveBashGroups });
  // Also needed when only `promote_on_timeout` is on.
  const jobs = config.bash.background || config.bash.promoteOnTimeout
    ? createJobManager({ cwd, maxJobs: config.bash.maxJobs ?? 4, ringKb: config.bash.ringKb ?? 256, liveGroups: groups })
    : undefined;

  const launcher = detectSandbox(platform, deps.env.PATH ?? "");
  const mode = config.sandbox?.mode ?? "off";
  let sandbox: SessionShell["bash"]["sandbox"];
  if (mode !== "off") {
    if (launcher) {
      const userHome = deps.homedir ?? osHomedir();
      sandbox = {
        kind: launcher,
        policy: {
          writable: [cwd, ...(config.sandbox?.extraWritable ?? [])],
          masked: [join(userHome, ".ssh"), join(userHome, ".aws"), join(userHome, ".gnupg"), home],
          network: config.sandbox?.network === true,
        },
      };
    } else if (mode === "require") {
      sandbox = { refused: `OS sandbox required ([sandbox] mode = "require") but unavailable. ${sandboxInstallHint(platform)}` };
    } else {
      onWarning(`OS sandbox unavailable ([sandbox] mode = "auto"): running bash unsandboxed. ${sandboxInstallHint(platform)}`);
    }
  }
  const sandboxCutsNetwork = sandbox !== undefined && "kind" in sandbox && !sandbox.policy.network;

  let networkStopped = readEstopState(home).network;
  let ending = false;
  /** Ends what is running when a stop arrives: everything for a stop of all or of bash, else what may use the network. */
  const watch = async (): Promise<void> => {
    if (ending) return;
    const state = readEstopState(home);
    const everything = state.all || state.tools.includes("bash");
    const cut = state.network && !networkStopped && !sandboxCutsNetwork;
    networkStopped = state.network;
    if ((!everything && !cut) || (groups.size === 0 && !jobs?.runningCount)) return;
    ending = true;
    try {
      onWarning("Emergency stop: ending the background commands of this session.");
      // Jobs first, as trees: once their shells are gone, a child that left the group cannot be found.
      await jobs?.killAll(KILLED_NOTE, everything ? undefined : (job) => job.networkIsolated);
      groups.killAll();
    } finally {
      ending = false;
    }
  };
  const timer = setInterval(() => void watch(), WATCH_MS);
  timer.unref?.();

  return {
    bash: {
      liveGroups: groups,
      ...(jobs ? { jobManager: jobs } : {}),
      ...(config.bash.background ? { background: true } : {}),
      ...(config.bash.promoteOnTimeout ? { promoteOnTimeout: true } : {}),
      ...(sandbox ? { sandbox } : {}),
      estop: () => ({ halted: estopReasonFor(home, "bash"), network: readEstopState(home).network }),
      ...(launcher ? { netIsolation: launcher } : {}),
    },
    checkEstop(call) {
      const reason = estopReasonFor(home, call.name, call.describe?.action);
      if (reason !== undefined) return reason;
      const state = readEstopState(home);
      if (!state.network && state.tools.length === 0) return undefined;
      const where = { cwd, home, stateFile: estopPath(home), platform };
      return reachesEstopState(call, where)
        ? "Emergency stop is active, and only you may lift it: run `karsa estop resume` in your own terminal."
        : undefined;
    },
    halted: () => (readEstopState(home).all ? estopReasonFor(home, "bash") : undefined),
    async close() {
      clearInterval(timer);
      await jobs?.closeAll().catch(() => {});
      groups.killAll();
    },
  };
}
