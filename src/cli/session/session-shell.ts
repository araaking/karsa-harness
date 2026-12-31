// What a session's shell runs under: its process groups, background jobs (F2-06), the OS sandbox and
// the emergency stop (F2-09). A running session notices a stop by itself and ends its background commands.

import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { estopPath, type Config } from "../../config";
import type { ToolCallInfo } from "../../core";
import { memoryDataDirs } from "../../memory";
import { reachesEstopState } from "../../permissions";
import { createLiveGroups, liveBashGroups, type LiveGroups } from "../../shared/live-groups";
import { errorMessage } from "../../shared/errors";
import { detectSandbox, isolateNetwork, probeSandbox, sandboxInstallHint, type SandboxKind, type SandboxPolicy } from "../../shared/sandbox";
import { createJobManager, type JobManager } from "../../tools";
import type { CliDeps } from "../deps";
import { estopReasonFor, readEstopState, watchEstop, type EstopState } from "../store/estop-store";
import type { Timers } from "../timers";

const KILLED_NOTE = "[stopped by the emergency stop]";
const NO_WAY_OFFLINE =
  "Emergency stop (network) is active and there is no OS sandbox to cut programs off from the network. Run `karsa estop resume` in your own terminal to clear it.";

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
  /**
   * Why Karsa may start no program of its own (verify commands, hooks) now: everything is stopped, or the
   * network is and nothing here could cut the program off.
   */
  halted(): string | undefined;
  /** The argv such a program is started as: cut off from the network while a network stop is on. */
  confine(argv: readonly string[]): string[];
  close(): Promise<void>;
}

/** Where common programs keep logins under the home folder: hidden from commands in the OS sandbox. */
const CREDENTIAL_PATHS = [
  ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".password-store",
  ".netrc", "_netrc", ".git-credentials", ".config/git/credentials", ".config/gh", ".config/glab-cli", ".config/hub",
  ".npmrc", ".yarnrc.yml", ".pypirc", ".pgpass", ".my.cnf", ".vault-token",
  ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".terraform.d/credentials.tfrc.json",
  ".docker/config.json", ".config/containers/auth.json", ".config/gcloud", ".config/op", ".config/rclone",
  ".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".gemini/oauth_creds.json",
  ".local/share/keyrings", "Library/Keychains",
];

export interface SessionShellOptions {
  config: Pick<Config, "bash" | "sandbox" | "memory">;
  cwd: string;
  home: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  onWarning: (message: string) => void;
  /** Tools answered by a server whose names do not say so (the memory server's): a network stop denies them. */
  serverTools?: readonly string[];
  /** Test seam: the clock of the emergency-stop watcher. */
  timers?: Pick<Timers, "every">;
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
    const broken = launcher && probeSandbox(launcher, deps.env.PATH ?? "");
    if (broken !== undefined) {
      const what = `the OS sandbox (${launcher}) is installed but does not work here: ${broken}`;
      if (mode === "require") sandbox = { refused: `OS sandbox required ([sandbox] mode = "require"), but ${what}` };
      else onWarning(`${what}. [sandbox] mode = "auto": running bash unsandboxed.`);
    } else if (launcher) {
      const userHome = deps.homedir ?? osHomedir();
      sandbox = {
        kind: launcher,
        policy: {
          writable: [cwd, ...(config.sandbox?.extraWritable ?? [])],
          masked: [
            ...CREDENTIAL_PATHS.map((path) => join(userHome, path)), home,
            // Sockets of the user's session bus, keyring, ssh-agent and rootless containers: they start or
            // sign things outside the sandbox. Linux only; a path that does not exist is left out.
            ...(launcher === "bwrap" && process.getuid ? [`/run/user/${process.getuid()}`] : []),
            ...memoryDataDirs({ settings: config.memory.settings, env: deps.env, userHome, cwd }),
          ],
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

  // What a network stop judges a call with: whether bash can be cut off here, and whose tools reach a server.
  const facts = { bashCut: launcher !== undefined, serverTools: new Set(opts.serverTools ?? []) };

  let networkStopped = readEstopState(home).network;
  let ending = false;
  /** Ends what is running when a stop arrives: everything for a stop of all or of bash, else what may use the network. */
  const watch = async (state: EstopState): Promise<void> => {
    if (ending) return;
    const everything = state.all || state.tools.includes("bash");
    const cut = state.network && !networkStopped && !sandboxCutsNetwork;
    networkStopped = state.network;
    if ((!everything && !cut) || (groups.size === 0 && !jobs?.runningCount)) return;
    ending = true;
    try {
      onWarning("Emergency stop: ending the background commands of this session.");
      // Jobs first, as trees: once their shells are gone, a child that left the group cannot be found.
      const keep = everything ? undefined : (job: { networkIsolated: boolean }) => job.networkIsolated;
      await jobs?.killAll(KILLED_NOTE, keep);
      // The jobs that were spared keep their process groups.
      groups.killAll(keep ? new Set(jobs?.groupsOf(keep)) : undefined);
    } finally {
      ending = false;
    }
  };
  const unwatch = watchEstop(
    home,
    (state) => void watch(state).catch((e) => onWarning(`Emergency stop: the background commands could not be ended: ${errorMessage(e)}`)),
    opts.timers,
  );

  return {
    bash: {
      liveGroups: groups,
      ...(jobs ? { jobManager: jobs } : {}),
      ...(config.bash.background ? { background: true } : {}),
      ...(config.bash.promoteOnTimeout ? { promoteOnTimeout: true } : {}),
      ...(sandbox ? { sandbox } : {}),
      estop: () => ({ halted: estopReasonFor(home, "bash", "bash", facts), network: readEstopState(home).network }),
      ...(launcher ? { netIsolation: launcher } : {}),
    },
    checkEstop(call) {
      const reason = estopReasonFor(home, call.name, call.describe?.action, { ...facts, args: call.args });
      if (reason !== undefined) return reason;
      const state = readEstopState(home);
      if (!state.network && state.tools.length === 0) return undefined;
      const where = { cwd, home, stateFile: estopPath(home), platform };
      return reachesEstopState(call, where)
        ? "Emergency stop is active, and only you may lift it: run `karsa estop resume` in your own terminal."
        : undefined;
    },
    halted() {
      const state = readEstopState(home);
      if (state.all) return estopReasonFor(home, "bash");
      return state.network && !launcher ? NO_WAY_OFFLINE : undefined;
    },
    confine: (argv) => (launcher && readEstopState(home).network ? isolateNetwork(launcher, argv) : [...argv]),
    async close() {
      unwatch();
      await jobs?.closeAll().catch(() => {});
      groups.killAll();
    },
  };
}
