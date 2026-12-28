// The gates a child runs under: the session's gate, made narrower and never wider. An agent profile
// adds its restriction on top; a worktree child is also kept inside its worktree.

import { homedir as osHomedir } from "node:os";
import { resolve } from "node:path";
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

function repoSpellings(repoRoot: string, home: string): string[] {
  const realRoot = realExistingSync(repoRoot);
  const bases = new Set<string>([repoRoot]);
  if (realRoot !== undefined) bases.add(realRoot);
  // On macOS, /var, /tmp and /etc are symlinks to /private/{var,tmp,etc}.
  if (realRoot?.startsWith("/private/")) {
    const alias = realRoot.slice("/private".length);
    if (realExistingSync(alias) === realRoot) bases.add(alias);
  }
  const out = new Set<string>();
  for (const base of bases) {
    out.add(base);
    if (base.startsWith(`${home}/`)) {
      const rest = base.slice(home.length);
      out.add(`~${rest}`);
      out.add(`$HOME${rest}`);
      out.add(`\${HOME}${rest}`);
    }
  }
  return [...out];
}

/**
 * Writes outside the worktree are refused before any question or allow rule. For bash this reads only
 * the command's text: a real boundary for shell commands needs `[sandbox]`.
 */
export function isolationGate(gate: ChildGate, opts: { worktree: string; repoRoot: string; homedir?: string | undefined }): ChildGate {
  const { worktree, repoRoot } = opts;
  const home = opts.homedir ?? osHomedir();
  const spellings = repoSpellings(repoRoot, home);
  const realWorktree = realExistingSync(worktree);
  const worktreeSpellings = realWorktree && realWorktree !== worktree ? [worktree, realWorktree] : [worktree];
  return async (call, signal) => {
    for (const target of targetsOf(call)) {
      const { action = call.name, resource = "" } = target.describe ?? {};
      if ((action === "write" || action === "edit") && !isInsideCwd(resolve(worktree, resource), worktree, process.platform)) {
        return deny(`worktree isolation: writes must stay inside ${worktree}; use a path relative to it`);
      }
      if (action !== "bash") continue;
      let outside = resource;
      for (const wt of worktreeSpellings) outside = outside.split(wt).join("");
      if (spellings.some((s) => outside.includes(s))) {
        return deny(`worktree isolation: the command names the main checkout; use paths relative to ${worktree}`);
      }
      if (SHARED_GIT.test(resource)) {
        return deny("worktree isolation: this git command changes what the main checkout shares");
      }
    }
    return gate(call, signal);
  };
}
