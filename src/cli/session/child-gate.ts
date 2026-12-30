// The gates a child runs under: the session's gate, made narrower and never wider. An agent profile
// adds its restriction on top; a worktree child is also kept inside its worktree.

import { realpathSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import type { GateDecision, Hooks, ToolCallInfo } from "../../core";
import { decide, isInsideCwd, type PolicyContext } from "../../permissions";
import { realExistingSync } from "../../shared/real-path";

export type ChildGate = NonNullable<Hooks["beforeToolCall"]>;

const deny = (reason: string): GateDecision => ({ decision: "deny", source: "rule", reason });

/** Every target of a call (`apply_patch` has several). */
const targetsOf = (call: ToolCallInfo): ToolCallInfo[] =>
  call.resources?.length ? call.resources.map((describe) => ({ ...call, describe, resources: undefined })) : [call];

export interface Restriction {
  restriction: NonNullable<PolicyContext["customMode"]>;
  cwd: string;
  platform?: string | undefined;
  readOnlyTools: ReadonlySet<string>;
}

/** Why the profile refuses this call, judged by the same policy step that judges `[modes]`. */
function refusal(call: ToolCallInfo, r: Restriction): string | undefined {
  const none = new Set<string>();
  const ctx: PolicyContext = {
    cwd: r.cwd,
    platform: (r.platform ?? process.platform) as NodeJS.Platform,
    rules: [],
    allow: [],
    allowAll: false,
    saved: [],
    irreversibleTools: none,
    defaultAllowTools: none,
    knownTools: none,
    readOnlyTools: r.readOnlyTools,
    customMode: r.restriction,
  };
  for (const target of targetsOf(call)) {
    const { step, verdict } = decide(target, ctx);
    if (step === "plan-mode" && verdict.kind === "deny") return verdict.reason;
  }
  return undefined;
}

/** `gate` still decides everything the profile lets through, so the two restrictions intersect. */
export function restrictedGate(gate: ChildGate, r: Restriction): ChildGate {
  return async (call, signal) => {
    const reason = refusal(call, r);
    return reason === undefined ? gate(call, signal) : deny(reason);
  };
}

/** git commands that change what the worktree shares with the main checkout (config, hooks, refs). */
const SHARED_GIT = /\bgit\s+(?:(?:-[cC]\s+\S+|-\S+)\s+)*(?:config|worktree|update-ref)\b|--git-dir|--work-tree|\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG\w*)\b|\.git\/(?:config|hooks)\b/;

/** Text as the system compares paths: Windows takes both slashes, and Windows and macOS ignore case. */
function foldText(text: string, platform: string): string {
  if (platform === "win32") return text.replace(/[\\/]+/g, "/").toLowerCase();
  return platform === "darwin" ? text.toLowerCase() : text;
}

/** The path the system itself gives a folder. On Windows it has no short (8.3) names; `realExistingSync` leaves them in. */
function systemPath(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** The ways a command can write each of `folders` (one folder under several names), folded by `foldText`. */
function spellingsOf(folders: readonly string[], home: string, platform: string): string[] {
  const bases = new Set<string>();
  for (const folder of folders) {
    bases.add(folder).add(systemPath(folder));
    const real = realExistingSync(folder);
    if (real !== undefined) bases.add(real);
    // On macOS, /var, /tmp and /etc are symlinks to /private/{var,tmp,etc}.
    if (real?.startsWith("/private/")) {
      const alias = real.slice("/private".length);
      if (realExistingSync(alias) === real) bases.add(alias);
    }
  }
  const out = new Set<string>();
  const homeStart = `${foldText(home, platform)}/`;
  for (const path of bases) {
    const base = foldText(path, platform);
    out.add(base);
    // Git Bash writes C:\work as /c/work.
    const drive = platform === "win32" ? /^([a-z]):(\/.*)$/.exec(base) : null;
    if (drive) out.add(`/${drive[1]}${drive[2]}`);
    if (base.startsWith(homeStart)) {
      const rest = base.slice(homeStart.length - 1);
      const names = ["$HOME", "${HOME}", ...(platform === "win32" ? ["$USERPROFILE", "${USERPROFILE}"] : [])];
      out.add(`~${rest}`);
      for (const name of names) out.add(foldText(name, platform) + rest);
    }
  }
  return [...out];
}

/** The root of the repository as the session spells it: `cwd` is that root or a folder below it. */
function rootAsSeen(cwd: string, repoRoot: string): string | undefined {
  const root = systemPath(repoRoot);
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (systemPath(folder) === root) return folder;
    if (dirname(folder) === folder) return undefined;
  }
}

/**
 * Writes outside the worktree are refused before any question or allow rule. For bash this reads only
 * the command's text: a real boundary for shell commands needs `[sandbox]`.
 */
export function isolationGate(
  gate: ChildGate,
  opts: {
    worktree: string;
    repoRoot: string;
    /** The session's folder. git may spell the root differently, and this is the spelling the model has seen. */
    cwd?: string | undefined;
    homedir?: string | undefined;
    platform?: NodeJS.Platform | undefined;
  },
): ChildGate {
  const { worktree, repoRoot } = opts;
  const platform = opts.platform ?? process.platform;
  const path = platform === "win32" ? win32 : posix;
  const home = opts.homedir ?? osHomedir();
  const asSeen = opts.cwd !== undefined ? rootAsSeen(opts.cwd, repoRoot) : undefined;
  const repo = spellingsOf(asSeen !== undefined ? [repoRoot, asSeen] : [repoRoot], home, platform);
  const own = spellingsOf([worktree], home, platform);
  return async (call, signal) => {
    for (const target of targetsOf(call)) {
      const { action = call.name, resource = "" } = target.describe ?? {};
      if ((action === "write" || action === "edit") && !isInsideCwd(path.resolve(worktree, resource), worktree, platform)) {
        return deny(`worktree isolation: writes must stay inside ${worktree}; use a path relative to it`);
      }
      if (action !== "bash") continue;
      const command = foldText(resource, platform);
      let outside = command;
      for (const wt of own) outside = outside.split(wt).join("");
      if (repo.some((s) => outside.includes(s))) {
        return deny(`worktree isolation: the command names the main checkout; use paths relative to ${worktree}`);
      }
      if (SHARED_GIT.test(resource) || SHARED_GIT.test(command)) {
        return deny("worktree isolation: this git command changes what the main checkout shares");
      }
    }
    return gate(call, signal);
  };
}
