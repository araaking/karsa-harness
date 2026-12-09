import type { ToolCallInfo } from "../core/hooks";
import {
  commandHasPrefix,
  extractPrefix,
  hardDeny,
  isSecretPath,
  isCompound,
  isReadOnlyCommand,
} from "./bash-analysis";
import { isInsideCwd, resolveConfigRules, type MatchContext, type Platform, type Rule } from "./rules";
import type { SavedRule } from "./store";

export interface PolicyContext {
  cwd: string;
  platform: Platform;
  rules: readonly Rule[];
  allow: readonly string[];
  allowAll: boolean;
  saved: readonly SavedRule[];
  irreversibleTools: ReadonlySet<string>;
  defaultAllowTools: ReadonlySet<string>;
  knownTools: ReadonlySet<string>;
}

export type Verdict =
  | { kind: "allow"; step: "explicit" | "saved" | "builtin" }
  | { kind: "deny"; reason: string }
  | { kind: "ask" };

/** `action` is the tool name when the tool gave no description; `resource` is then empty. */
export function actionAndResource(call: ToolCallInfo): { action: string; resource: string } {
  return { action: call.describe?.action ?? call.name, resource: call.describe?.resource ?? "" };
}

function matchesAllowFlag(value: string, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (ctx.knownTools.has(value)) return value === call.name;
  // Any other value is a bash command prefix.
  return action === "bash" && commandHasPrefix(resource, value);
}

function matchesSaved(rule: SavedRule, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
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

/** Evaluates the decision order of PLAN.md "Izin": first match wins. */
export function evaluate(call: ToolCallInfo, ctx: PolicyContext): Verdict {
  const { action, resource } = actionAndResource(call);
  const irreversible = ctx.irreversibleTools.has(call.name);
  const match: MatchContext = { cwd: ctx.cwd, platform: ctx.platform };

  // 1. Hard deny.
  if (action === "bash") {
    const hit = hardDeny(resource);
    if (hit) return { kind: "deny", reason: `this command is blocked as catastrophic (${hit})` };
  }

  // 2 and 3 (config part). Deny rules first; then the last matching allow/ask rule.
  const configVerdict = resolveConfigRules(ctx.rules, action, resource, match, irreversible ? call.name : undefined);
  if (configVerdict?.effect === "deny") {
    return { kind: "deny", reason: `denied by the rule "${configVerdict.rule.action} ${configVerdict.rule.resource}"` };
  }
  if (configVerdict?.effect === "ask") return { kind: "ask" };
  if (configVerdict?.effect === "allow") return { kind: "allow", step: "explicit" };

  // 3. --allow flags and --allow-all.
  if (ctx.allow.some((v) => matchesAllowFlag(v, call, action, resource, ctx))) return { kind: "allow", step: "explicit" };
  if (ctx.allowAll && !irreversible) return { kind: "allow", step: "explicit" };

  // 4. Saved "always" rules.
  if (ctx.saved.some((r) => matchesSaved(r, call, action, resource, ctx))) return { kind: "allow", step: "saved" };

  // 5. Built-in allows.
  if (action === "read" && !isSecretPath(resource) && isInsideCwd(resource, ctx.cwd, ctx.platform)) return { kind: "allow", step: "builtin" };
  if (action === "bash" && isReadOnlyCommand(resource)) return { kind: "allow", step: "builtin" };
  if (ctx.defaultAllowTools.has(call.name) && !irreversible) return { kind: "allow", step: "builtin" };

  // 6. Ask.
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
  if (action === "bash") {
    if (isCompound(resource)) return null;
    const prefix = extractPrefix(resource);
    return prefix ? { kind: "bash_prefix", prefix: prefix.join(" ") } : null;
  }
  if (action === "read") return null;
  if (action === "write" || action === "edit") return { kind: "tool_in_cwd", tool: call.name, cwd: ctx.cwd };
  return { kind: "tool", tool: call.name };
}
