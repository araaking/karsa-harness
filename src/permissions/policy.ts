import type { PermissionMode } from "../config";
import type { ToolCallInfo } from "../core/hooks";
import {
  commandHasPrefix,
  extractPrefix,
  hardDeny,
  isSecretPath,
  isCompound,
  isReadOnlyCommand,
  mentionsSecretPath,
  runsGit,
  tokenize,
} from "./bash-analysis";
import { isProtected, isProtectedTarget } from "./protected";
import { isInsideCwd, resolveConfigRules, resolveRealTarget, type MatchContext, type Platform, type Rule } from "./rules";
import { blockingFindings, hasScanFindings } from "./shell-scan";
import type { SavedRule } from "./store";

export interface PolicyContext {
  cwd: string;
  /** Extra folders a `read` may use without asking (ACP `additionalDirectories`). */
  additionalCwds?: readonly string[];
  platform: Platform;
  rules: readonly Rule[];
  allow: readonly string[];
  allowAll: boolean;
  saved: readonly SavedRule[];
  irreversibleTools: ReadonlySet<string>;
  defaultAllowTools: ReadonlySet<string>;
  knownTools: ReadonlySet<string>;
  /** Tools marked read-only (allowed during plan mode alongside built-in read-only checks). */
  readOnlyTools?: ReadonlySet<string>;
  /** When true, every mutating action is denied at the gate (even with `--allow-all` or config allow rules). */
  planMode?: boolean;
  /** Approval posture: `strict`, `ask` (default), `auto-edit`, or `auto` (same as allowAll). */
  permissionMode?: PermissionMode;
  /** Tool names granted "for this session" (in memory only). Optional: none when absent. */
  sessionGrants?: ReadonlySet<string>;
  /**
   * Set by the gate once this session let something write into a `.git` folder (or run `git config`).
   * From then on the repo config may name programs for `git status`/`diff`/`log`/`show` to run
   * (`core.fsmonitor`, `diff.external`, `core.pager`), so no git command is waved through by the
   * built-in allow or a saved prefix for the rest of the session; each one asks.
   */
  repoConfigTouched?: boolean;
  /**
   * Set by the gate for a git command in an untrusted folder whose repository (see `inspectRepoConfig`)
   * may run its own programs: no built-in, saved or session allow covers it.
   */
  repoExecConfig?: boolean;
}

export type Verdict =
  | { kind: "allow"; step: "explicit" | "saved" | "session" | "builtin" }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; /** An explicit config `ask` rule decided this. */ byRule?: true; /** Why, when an allow was withheld. */ reason?: string };

export type DecidingStep =
  | "hard-deny"
  | "shell-scan"
  | "plan-mode"
  | "config-rule"
  | "allow-flag"
  | "mode"
  | "saved-rule"
  | "session-grant"
  | "built-in"
  | "default-tool"
  | "default";

export interface Decision {
  verdict: Verdict;
  step: DecidingStep;
  /** The config rule that decided. */
  rule?: Rule;
}

export const REPO_EXEC_REASON = "this git repository can run its own programs and the folder is not trusted";

/** `action` is the tool name when the tool gave no description; `resource` is then empty. */
export function actionAndResource(call: ToolCallInfo): { action: string; resource: string } {
  return { action: call.describe?.action ?? call.name, resource: call.describe?.resource ?? "" };
}

/**
 * Deleting a skill, and importing one from a URL (remote text that becomes persistent instructions),
 * are deliberately harder to allow away than editing one: no session grant, saved rule or --allow-all
 * covers them; an explicit tool allow or config rule still can.
 */
function isGuardedSkillCall(call: ToolCallInfo): boolean {
  if (call.name !== "skill_manage") return false;
  const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
  return args.action === "delete" || args.action === "import_url";
}

function matchesAllowFlag(value: string, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (ctx.knownTools.has(value)) return value === call.name;
  // Any other value is a bash command prefix.
  return action === "bash" && commandHasPrefix(resource, value);
}

/** Is this a (simple) git command? Used to switch off the git allows once the repo config may be tampered with. */
function isGitCommand(resource: string): boolean {
  return (tokenize(resource) ?? [])[0] === "git";
}

/** Must this git command be confirmed because the repository may name programs for git to run? */
function gitAllowWithheld(resource: string, ctx: PolicyContext): boolean {
  if (ctx.repoConfigTouched && isGitCommand(resource)) return true;
  return ctx.repoExecConfig === true && runsGit(resource);
}

const WRITE_ACTIONS: ReadonlySet<string> = new Set(["write", "edit"]);
const PLAN_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "todo",
  "ask_user",
  "skill_view",
  "skills_list",
]);
export const PLAN_MODE_DENY_REASON = "plan mode: describe the plan; do not change anything";

function matchesSaved(rule: SavedRule, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (isGuardedSkillCall(call)) return false; // a saved "always skill_manage" from a patch must not cover deletes
  switch (rule.kind) {
    case "bash_prefix":
      if (gitAllowWithheld(resource, ctx) || mentionsSecretPath(resource)) return false;
      return action === "bash" && commandHasPrefix(resource, rule.prefix);
    case "tool":
      // A saved whole-tool allow must never cover bash (it would allow compound commands) or irreversible tools.
      return rule.tool === call.name && action !== "bash" && !ctx.irreversibleTools.has(call.name);
    case "tool_in_cwd": {
      if (rule.tool !== call.name || action !== call.name) return false;
      if (ctx.irreversibleTools.has(call.name)) return false;
      const same = isInsideCwd(rule.cwd, ctx.cwd, ctx.platform) && isInsideCwd(ctx.cwd, rule.cwd, ctx.platform);
      // `.git/**` and Karsa's data folder never ride on "always in this folder".
      return same && isInsideCwd(resource, ctx.cwd, ctx.platform) && !isProtectedTarget(resource, ctx.cwd, ctx.platform);
    }
  }
}

function targetIsSecret(resource: string, cwd: string, platform: Platform): boolean {
  if (isSecretPath(resource)) return true;
  const real = resolveRealTarget(resource, cwd, platform);
  return real === undefined || isSecretPath(real);
}

/** Whether a session grant for this tool may cover this call (the grant itself is checked by the caller). */
export function sessionGrantApplies(
  call: ToolCallInfo,
  ctx: Pick<PolicyContext, "irreversibleTools" | "repoExecConfig"> & Partial<Pick<PolicyContext, "cwd" | "platform">>,
): boolean {
  if (ctx.irreversibleTools.has(call.name)) return false;
  if (isGuardedSkillCall(call)) return false;
  const { action, resource } = actionAndResource(call);
  if (action === "bash" && hasScanFindings(resource)) return false; // suspicious shapes are confirmed one by one
  if (action === "bash") return !mentionsSecretPath(resource) && !(ctx.repoExecConfig && runsGit(resource));
  if (action === "read" || action === "write" || action === "edit") {
    const protectedWrite = WRITE_ACTIONS.has(action);
    if (ctx.cwd !== undefined && ctx.platform !== undefined) {
      if (protectedWrite && isProtectedTarget(resource, ctx.cwd, ctx.platform)) return false;
      return !targetIsSecret(resource, ctx.cwd, ctx.platform);
    }
    if (protectedWrite && isProtected(resource)) return false;
    return !isSecretPath(resource);
  }
  return true;
}

const allow = (step: "explicit" | "saved" | "session" | "builtin"): Verdict => ({ kind: "allow", step });
const deny = (reason: string): Verdict => ({ kind: "deny", reason });

/** Evaluates the decision order of PLAN.md "Izin" (first match wins) and says which step decided. */
export function decide(call: ToolCallInfo, ctx: PolicyContext): Decision {
  const { action, resource } = actionAndResource(call);
  const irreversible = ctx.irreversibleTools.has(call.name);
  const match: MatchContext = { cwd: ctx.cwd, platform: ctx.platform };

  // 1. Hard deny, then the shell scan's blocking findings (download-and-run shapes and
  // redirections onto secret files). A block wins over every allow below, config included.
  if (action === "bash") {
    const hit = hardDeny(resource);
    if (hit) return { step: "hard-deny", verdict: deny(`this command is blocked as catastrophic (${hit})`) };
    const blocked = blockingFindings(resource);
    if (blocked.length > 0) {
      return { step: "shell-scan", verdict: deny(`blocked by the shell scan (${blocked.map((f) => f.detail).join("; ")})`) };
    }
  }

  // 1b. Plan mode: deny every mutating call before any allow rule, `--allow-all`, saved rule, or session grant.
  if (ctx.planMode) {
    const allowedInPlan =
      PLAN_ALLOWED_TOOLS.has(call.name) ||
      ctx.readOnlyTools?.has(call.name) === true ||
      (action === "bash" && isReadOnlyCommand(resource) && !(ctx.repoExecConfig && runsGit(resource)));
    if (!allowedInPlan) return { step: "plan-mode", verdict: deny(PLAN_MODE_DENY_REASON) };
  }

  // 2 and 3 (config part). Deny rules first; then the last matching allow/ask rule.
  const configVerdict = resolveConfigRules(
    ctx.rules,
    action,
    resource,
    match,
    irreversible ? call.name : undefined,
    call.name,
  );
  if (configVerdict) {
    const { effect, rule } = configVerdict;
    const verdict: Verdict =
      effect === "deny"
        ? deny(`denied by the rule "${rule.action} ${rule.resource}"`)
        : effect === "ask"
          ? { kind: "ask", byRule: true }
          : allow("explicit");
    return { step: "config-rule", rule, verdict };
  }

  const mode: PermissionMode = ctx.permissionMode ?? (ctx.allowAll ? "auto" : "ask");
  const isStrict = mode === "strict";

  // 3. --allow flags and auto / --allow-all. (A skill delete still asks: neither a session grant nor
  // auto covers it; an explicit tool allow or config rule still can.)
  if (ctx.allow.some((v) => matchesAllowFlag(v, call, action, resource, ctx))) return { step: "allow-flag", verdict: allow("explicit") };
  // auto / --allow-all does not cover a write into `.git/` or Karsa's data folder, nor a command that
  // names a secret file: those always ask.
  const protectedWrite = WRITE_ACTIONS.has(action) && isProtectedTarget(resource, ctx.cwd, ctx.platform);
  const auto = (ctx.allowAll || mode === "auto") && !isStrict;
  const secretCommand = action === "bash" && mentionsSecretPath(resource);
  if (auto && !irreversible && !isGuardedSkillCall(call) && !protectedWrite && !secretCommand) {
    return { step: "mode", verdict: allow("explicit") };
  }

  // 4. Saved "always" rules. Skipped in `strict` mode; warned bash shapes never ride on saved prefixes.
  const scanFlagged = action === "bash" && hasScanFindings(resource);
  if (!isStrict && !scanFlagged && ctx.saved.some((r) => matchesSaved(r, call, action, resource, ctx))) {
    return { step: "saved-rule", verdict: allow("saved") };
  }

  // 5. Session grants ("allow this tool for the rest of this session"). Skipped in `strict` mode.
  if (!isStrict && ctx.sessionGrants?.has(call.name) && sessionGrantApplies(call, ctx)) {
    return { step: "session-grant", verdict: allow("session") };
  }

  // 6. Built-in allows.
  if (
    action === "read" &&
    !targetIsSecret(resource, ctx.cwd, ctx.platform) &&
    (isInsideCwd(resource, ctx.cwd, ctx.platform) ||
      (ctx.additionalCwds ?? []).some((d) => isInsideCwd(resource, d, ctx.platform)))
  ) {
    return { step: "built-in", verdict: allow("builtin") };
  }
  // auto-edit mode approves write/edit inside the project folder (still never secret or protected targets).
  if (
    mode === "auto-edit" &&
    WRITE_ACTIONS.has(action) &&
    !irreversible &&
    !protectedWrite &&
    !targetIsSecret(resource, ctx.cwd, ctx.platform) &&
    isInsideCwd(resource, ctx.cwd, ctx.platform)
  ) {
    return { step: "mode", verdict: allow("builtin") };
  }
  if (!isStrict && action === "bash" && isReadOnlyCommand(resource) && !gitAllowWithheld(resource, ctx)) {
    return { step: "built-in", verdict: allow("builtin") };
  }
  if (ctx.defaultAllowTools.has(call.name) && !irreversible) return { step: "default-tool", verdict: allow("builtin") };

  // 7. Ask.
  let reason: string | undefined;
  if (action === "bash" && ctx.repoExecConfig && runsGit(resource)) reason = REPO_EXEC_REASON;
  else if (auto && secretCommand) {
    const prefix = extractPrefix(resource);
    reason = `the command names a secret file, which auto mode does not cover; allow it with ${prefix && !isCompound(resource) ? `--allow "${prefix.join(" ")}" or ` : ""}a [[permissions.rules]] entry for bash`;
  }
  return { step: "default", verdict: { kind: "ask", ...(reason !== undefined ? { reason } : {}) } };
}

export function evaluate(call: ToolCallInfo, ctx: PolicyContext): Verdict {
  return decide(call, ctx).verdict;
}

export interface Explanation extends Decision {
  /** The shortest flag or config rule that would allow a call that is now asked or denied. */
  allowWith?: string;
}

function ruleText(rule: Rule): string {
  return `[[permissions.rules]] action = ${JSON.stringify(rule.action)}, resource = ${JSON.stringify(rule.resource)}, effect = "allow"`;
}

function howToAllow(call: ToolCallInfo, ctx: PolicyContext, decision: Decision): string | undefined {
  if (decision.step === "hard-deny" || decision.step === "shell-scan") return undefined;
  if (decision.step === "plan-mode") return "leave plan mode";
  if (decision.rule && decision.verdict.kind !== "allow") {
    return `remove the ${decision.rule.effect} rule "${decision.rule.action} ${decision.rule.resource}"`;
  }
  const { action, resource } = actionAndResource(call);
  const allowed = (next: PolicyContext): boolean => evaluate(call, next).kind === "allow";
  const prefix = action === "bash" && !isCompound(resource) ? extractPrefix(resource)?.join(" ") : undefined;
  const flag = action === "bash" ? prefix : call.name;
  if (flag !== undefined && allowed({ ...ctx, allow: [...ctx.allow, flag] })) return `--allow ${JSON.stringify(flag)}`;
  // A compound command only matches a rule whose resource is exactly `*`.
  const resources = action === "bash" && isCompound(resource) ? ["*"] : [resource || "*", "*"];
  for (const r of resources) {
    const rule: Rule = { action: action === "bash" ? action : call.name, resource: r, effect: "allow" };
    if (allowed({ ...ctx, rules: [...ctx.rules, rule] })) return ruleText(rule);
  }
  return undefined;
}

/** What the gate would decide for this call, which step decided, and how to allow it. */
export function explain(call: ToolCallInfo, ctx: PolicyContext): Explanation {
  const decision = decide(call, ctx);
  if (decision.verdict.kind === "allow") return decision;
  const allowWith = howToAllow(call, ctx, decision);
  return { ...decision, ...(allowWith !== undefined ? { allowWith } : {}) };
}

/**
 * What an "allow always" answer would save for this call, or null when the option must not be offered:
 * irreversible tools, compound bash commands, bash commands without a safe prefix, and `read`
 * (its only asks are for paths outside cwd, and a saved rule would open every path).
 */
export function savedRuleFor(call: ToolCallInfo, ctx: PolicyContext): SavedRule | null {
  const { action, resource } = actionAndResource(call);
  if (ctx.irreversibleTools.has(call.name)) return null;
  if (isGuardedSkillCall(call)) return null; // never offered: a delete is confirmed every time
  if (action === "bash" && hasScanFindings(resource)) return null; // never offered for scanned shapes
  if (action === "bash") {
    // A saved prefix never covers these, so it is not offered.
    if (isCompound(resource) || mentionsSecretPath(resource) || gitAllowWithheld(resource, ctx)) return null;
    const prefix = extractPrefix(resource);
    return prefix ? { kind: "bash_prefix", prefix: prefix.join(" ") } : null;
  }
  if (action === "read") return null;
  if (action === "write" || action === "edit") {
    if (isProtectedTarget(resource, ctx.cwd, ctx.platform)) return null; // `.git/**` is confirmed one call at a time
    return { kind: "tool_in_cwd", tool: call.name, cwd: ctx.cwd };
  }
  return { kind: "tool", tool: call.name };
}

/** Does an allowed call put the repo config at risk (a write into `.git/`, `git config`, …)? The gate uses it to set `repoConfigTouched`. */
export function touchesRepoConfig(call: ToolCallInfo, cwd: string, platform: Platform): boolean {
  const { action, resource } = actionAndResource(call);
  if (WRITE_ACTIONS.has(action)) return isProtectedTarget(resource, cwd, platform);
  if (action !== "bash") return false;
  if (/\bgit\s+(?:-\S+\s+)*config\b|\bGIT_CONFIG|--git-dir/.test(resource)) return true;
  return resource.split(/[\s;&|<>()'"`=]+/).some((w) => w !== "" && isProtected(w));
}
