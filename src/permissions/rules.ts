import path from "node:path";
import { commandVariants, isCompound } from "./bash-analysis";

/** An explicit rule from config. `resource` supports `*` wildcards. */
export interface Rule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export type Platform = NodeJS.Platform;

const PATH_ACTIONS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

export function globToRegExp(pattern: string, ignoreCase = false): RegExp {
  const src = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${src}$`, ignoreCase ? "is" : "s");
}

export function globMatch(pattern: string, text: string, ignoreCase = false): boolean {
  return globToRegExp(pattern, ignoreCase).test(text);
}

function pathApi(platform: Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Resolves against cwd and folds slashes and (on Windows) case, so two spellings of one path compare equal. */
export function normalizePath(target: string, cwd: string, platform: Platform): string {
  const resolved = pathApi(platform).resolve(cwd, target);
  return platform === "win32" ? resolved.replace(/\\/g, "/").toLowerCase() : resolved;
}

/** After resolving both, is `target` equal to `cwd` or beneath it? Empty targets are never inside. */
export function isInsideCwd(target: string, cwd: string, platform: Platform): boolean {
  if (target.trim() === "") return false;
  const p = pathApi(platform);
  const base = p.resolve(cwd);
  const full = p.resolve(base, target);
  const fold = (s: string): string => (platform === "win32" ? s.toLowerCase() : s);
  const rel = p.relative(fold(base), fold(full));
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false; // different drive
  return rel !== ".." && !rel.startsWith(`..${p.sep}`);
}

function foldPattern(pattern: string, platform: Platform): string {
  return platform === "win32" ? pattern.replace(/\\/g, "/").toLowerCase() : pattern;
}

export interface MatchContext {
  cwd: string;
  platform: Platform;
}

/** Broad matching, used for deny and ask rules: compound commands are checked per segment too. */
export function ruleMatchesBroad(rule: Rule, action: string, resource: string, ctx: MatchContext): boolean {
  if (!globMatch(rule.action, action)) return false;
  if (rule.resource === "*") return true;
  if (action === "bash") return commandVariants(resource).some((v) => globMatch(rule.resource, v));
  if (PATH_ACTIONS.has(action) && resource !== "") {
    return globMatch(foldPattern(rule.resource, ctx.platform), normalizePath(resource, ctx.cwd, ctx.platform));
  }
  return globMatch(rule.resource, resource);
}

/**
 * Strict matching, used for allow rules. A compound bash command only matches a rule whose resource
 * is exactly `*`; everything else must match the whole command string.
 */
export function ruleMatchesAllow(rule: Rule, action: string, resource: string, ctx: MatchContext): boolean {
  if (!globMatch(rule.action, action)) return false;
  if (rule.resource === "*") return true;
  if (action === "bash") {
    if (isCompound(resource)) return false;
    return globMatch(rule.resource, resource.trim());
  }
  if (PATH_ACTIONS.has(action) && resource !== "") {
    return globMatch(foldPattern(rule.resource, ctx.platform), normalizePath(resource, ctx.cwd, ctx.platform));
  }
  return globMatch(rule.resource, resource);
}

export interface ConfigVerdict {
  effect: "deny" | "allow" | "ask";
  rule: Rule;
}

/**
 * Resolves the explicit config rules for one call. Any matching deny wins (step 2 outranks step 3).
 * Otherwise the LAST matching allow/ask rule decides. `exactAction` limits allow rules to ones that name
 * the action literally (used for irreversible tools, so `*` cannot allow them).
 */
export function resolveConfigRules(
  rules: readonly Rule[],
  action: string,
  resource: string,
  ctx: MatchContext,
  exactAction?: string,
): ConfigVerdict | undefined {
  for (const rule of rules) {
    if (rule.effect === "deny" && ruleMatchesBroad(rule, action, resource, ctx)) return { effect: "deny", rule };
  }
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i] as Rule;
    if (rule.effect === "ask" && ruleMatchesBroad(rule, action, resource, ctx)) return { effect: "ask", rule };
    if (rule.effect === "allow") {
      if (exactAction !== undefined && rule.action !== exactAction) continue;
      if (ruleMatchesAllow(rule, action, resource, ctx)) return { effect: "allow", rule };
    }
  }
  return undefined;
}
