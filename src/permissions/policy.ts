import type { ToolCallInfo } from "../core/hooks";
import {
  commandHasPrefix,
  extractPrefix,
  hardDeny,
  isSecretPath,
  isCompound,
  isReadOnlyCommand,
  mentionsSecretPath,
} from "./bash-analysis";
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
  /** Tool names granted "for this session" (in memory only). Optional: none when absent. */
  sessionGrants?: ReadonlySet<string>;
}

export type Verdict =
  | { kind: "allow"; step: "explicit" | "saved" | "session" | "builtin" }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; /** An explicit config `ask` rule decided this. */ byRule?: true };

/** `action` is the tool name when the tool gave no description; `resource` is then empty. */
export function actionAndResource(call: ToolCallInfo): { action: string; resource: string } {
  return { action: call.describe?.action ?? call.name, resource: call.describe?.resource ?? "" };
}

/** Deleting a skill is deliberately harder to allow away than editing one. */
function isSkillDelete(call: ToolCallInfo): boolean {
  if (call.name !== "skill_manage") return false;
  const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
  return args.action === "delete";
}

function matchesAllowFlag(value: string, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (ctx.knownTools.has(value)) return value === call.name;
  // Any other value is a bash command prefix.
  return action === "bash" && commandHasPrefix(resource, value);
}

function matchesSaved(rule: SavedRule, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (isSkillDelete(call)) return false; // a saved "always skill_manage" from a patch must not cover deletes
  switch (rule.kind) {
    case "bash_prefix":
      return action === "bash" && commandHasPrefix(resource, rule.prefix);
    case "tool":
      // A saved whole-tool allow must never cover bash (it would allow compound commands) or irreversible tools.
      return rule.tool === call.name && action !== "bash" && !ctx.irreversibleTools.has(call.name);
    case "tool_in_cwd": {
      if (rule.tool !== call.name || action !== call.name) return false;
      if (ctx.irreversibleTools.has(call.name)) return false;
      const same = isInsideCwd(rule.cwd, ctx.cwd, ctx.platform) && isInsideCwd(ctx.cwd, rule.cwd, ctx.platform);
      return same && isInsideCwd(resource, ctx.cwd, ctx.platform);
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
  ctx: Pick<PolicyContext, "irreversibleTools"> & Partial<Pick<PolicyContext, "cwd" | "platform">>,
): boolean {
  if (ctx.irreversibleTools.has(call.name)) return false;
  if (isSkillDelete(call)) return false;
  const { action, resource } = actionAndResource(call);
  if (action === "bash" && hasScanFindings(resource)) return false; // suspicious shapes are confirmed one by one
  if (action === "bash") return !mentionsSecretPath(resource);
  if (action === "read" || action === "write" || action === "edit") {
    if (ctx.cwd !== undefined && ctx.platform !== undefined) return !targetIsSecret(resource, ctx.cwd, ctx.platform);
    return !isSecretPath(resource);
  }
  return true;
}

/** Evaluates the decision order of PLAN.md "Izin": first match wins. */
export function evaluate(call: ToolCallInfo, ctx: PolicyContext): Verdict {
  const { action, resource } = actionAndResource(call);
  const irreversible = ctx.irreversibleTools.has(call.name);
  const match: MatchContext = { cwd: ctx.cwd, platform: ctx.platform };

  // 1. Hard deny, then the shell scan's blocking findings (download-and-run shapes and
  // redirections onto secret files). A block wins over every allow below, config included.
  if (action === "bash") {
    const hit = hardDeny(resource);
    if (hit) return { kind: "deny", reason: `this command is blocked as catastrophic (${hit})` };
    const blocked = blockingFindings(resource);
    if (blocked.length > 0) {
      return { kind: "deny", reason: `blocked by the shell scan (${blocked.map((f) => f.detail).join("; ")})` };
    }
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
  if (configVerdict?.effect === "deny") {
    return { kind: "deny", reason: `denied by the rule "${configVerdict.rule.action} ${configVerdict.rule.resource}"` };
  }
  if (configVerdict?.effect === "ask") return { kind: "ask", byRule: true };
  if (configVerdict?.effect === "allow") return { kind: "allow", step: "explicit" };

  // 3. --allow flags and --allow-all. (A skill delete still asks: neither a session grant nor
  // --allow-all covers it; an explicit tool allow or config rule still can.)
  if (ctx.allow.some((v) => matchesAllowFlag(v, call, action, resource, ctx))) return { kind: "allow", step: "explicit" };
  if (ctx.allowAll && !irreversible && !isSkillDelete(call)) return { kind: "allow", step: "explicit" };

  // 4. Saved "always" rules. A bash command the shell scan flagged (warn — blocks already denied
  // above) is never waved through by a saved prefix: the saved approval was for a narrower shape.
  const scanFlagged = action === "bash" && hasScanFindings(resource);
  if (!scanFlagged && ctx.saved.some((r) => matchesSaved(r, call, action, resource, ctx))) return { kind: "allow", step: "saved" };

  // 5. Session grants ("allow this tool for the rest of this session"). Never for irreversible tools,
  // and never for a call that touches a secret file.
  if (ctx.sessionGrants?.has(call.name) && sessionGrantApplies(call, ctx)) return { kind: "allow", step: "session" };

  // 6. Built-in allows.
  if (
    action === "read" &&
    !targetIsSecret(resource, ctx.cwd, ctx.platform) &&
    (isInsideCwd(resource, ctx.cwd, ctx.platform) ||
      (ctx.additionalCwds ?? []).some((d) => isInsideCwd(resource, d, ctx.platform)))
  ) {
    return { kind: "allow", step: "builtin" };
  }
  if (action === "bash" && isReadOnlyCommand(resource)) return { kind: "allow", step: "builtin" };
  if (ctx.defaultAllowTools.has(call.name) && !irreversible) return { kind: "allow", step: "builtin" };

  // 7. Ask.
  return { kind: "ask" };
}

/**
 * What an "allow always" answer would save for this call, or null when the option must not be offered:
 * irreversible tools, compound bash commands, bash commands without a safe prefix, and `read`
 * (its only asks are for paths outside cwd, and a saved rule would open every path).
 */
export function savedRuleFor(call: ToolCallInfo, ctx: PolicyContext): SavedRule | null {
  const { action, resource } = actionAndResource(call);
  if (ctx.irreversibleTools.has(call.name)) return null;
  if (isSkillDelete(call)) return null; // never offered: a delete is confirmed every time
  if (action === "bash" && hasScanFindings(resource)) return null; // never offered for scanned shapes
  if (action === "bash") {
    if (isCompound(resource)) return null;
    const prefix = extractPrefix(resource);
    return prefix ? { kind: "bash_prefix", prefix: prefix.join(" ") } : null;
  }
  if (action === "read") return null;
  if (action === "write" || action === "edit") return { kind: "tool_in_cwd", tool: call.name, cwd: ctx.cwd };
  return { kind: "tool", tool: call.name };
}
