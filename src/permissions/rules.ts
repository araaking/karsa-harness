import path from "node:path";
import { realExistingSync } from "../core";
import { compileWildcard } from "../shared/glob";
import { commandVariants, isCompound } from "./bash-analysis";
import {
  wasmGlobMatch,
  wasmIsResolvedInsideCwd,
  wasmNormalizePath,
  wasmResolveConfigRules,
  wasmRuleMatchesAllow,
  wasmRuleMatchesBroad,
} from "./perms-wasm";

/** An explicit rule from config. `resource` supports `*` wildcards. */
export interface Rule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export type Platform = NodeJS.Platform;

const PATH_ACTIONS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

export function globMatch(pattern: string, text: string, ignoreCase = false): boolean {
  return wasmGlobMatch(pattern, text, ignoreCase) ?? compileWildcard(pattern, ignoreCase)(text);
}

function pathApi(platform: Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function normalizePathFallback(target: string, cwd: string, platform: Platform): string {
  const resolved = pathApi(platform).resolve(cwd, target);
  return platform === "win32" ? resolved.replace(/\\/g, "/").toLowerCase() : resolved;
}

/** Resolves against cwd and folds slashes and (on Windows) case, so two spellings of one path compare equal. */
export function normalizePath(target: string, cwd: string, platform: Platform): string {
  return wasmNormalizePath(target, cwd, platform) ?? normalizePathFallback(target, cwd, platform);
}

/** Resolves symlinks on the host platform so symlinked paths inside `cwd` cannot escape containment. */
export function resolveRealTarget(target: string, cwd: string, platform: Platform): string | undefined {
  const p = pathApi(platform);
  const full = p.resolve(cwd, target);
  if (platform !== process.platform) return full;
  return realExistingSync(full);
}

/** After resolving both (following symlinks on the host OS), is `target` equal to `cwd` or beneath it? Empty targets are never inside. */
export function isInsideCwd(target: string, cwd: string, platform: Platform): boolean {
  if (target.trim() === "") return false;
  const p = pathApi(platform);
  const rawBase = p.resolve(cwd);
  const rawFull = p.resolve(rawBase, target);
  const base = platform === process.platform ? realExistingSync(rawBase) : rawBase;
  const full = platform === process.platform ? realExistingSync(rawFull) : rawFull;
  if (base === undefined || full === undefined) return false;
  const wasm = wasmIsResolvedInsideCwd(base, full, platform);
  if (wasm !== undefined) return wasm;
  const fold = (s: string): string => (platform === "win32" ? s.toLowerCase() : s);
  const rel = p.relative(fold(base), fold(full));
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false; // different drive
  return rel !== ".." && !rel.startsWith(`..${p.sep}`);
}

function foldPattern(pattern: string, platform: Platform): string {
  return platform === "win32" ? pattern.replace(/\\/g, "/").toLowerCase() : pattern;
}

export function realizeAllowPattern(pattern: string, platform: Platform): string {
  if (platform !== process.platform) return foldPattern(pattern, platform);
  const star = pattern.indexOf("*");
  const prefix = star === -1 ? pattern : pattern.slice(0, star);
  const sepIdx = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
  if (sepIdx <= 0) return foldPattern(pattern, platform);
  const dirPart = prefix.slice(0, sepIdx);
  const rest = pattern.slice(sepIdx);
  const realDir = realExistingSync(dirPart);
  return foldPattern(realDir !== undefined ? `${realDir}${rest}` : pattern, platform);
}

function actionMatches(ruleAction: string, action: string, toolName?: string): boolean {
  if (globMatch(ruleAction, action)) return true;
  return toolName !== undefined && toolName !== action && globMatch(ruleAction, toolName);
}

export interface MatchContext {
  cwd: string;
  platform: Platform;
}

/** Broad matching, used for deny and ask rules: compound commands are checked per segment too. */
export function ruleMatchesBroad(
  rule: Rule,
  action: string,
  resource: string,
  ctx: MatchContext,
  toolName?: string,
): boolean {
  const isPath = PATH_ACTIONS.has(action) && resource !== "" && rule.resource !== "*";
  const realResource = isPath ? resolveRealTarget(resource, ctx.cwd, ctx.platform) : undefined;
  const rpat = isPath && ctx.platform === process.platform && actionMatches(rule.action, action, toolName)
    ? realizeAllowPattern(rule.resource, ctx.platform)
    : "";
  const wasm = wasmRuleMatchesBroad(rule, rpat, action, resource, ctx.cwd, ctx.platform, realResource, toolName);
  if (wasm !== undefined) return wasm;
  if (!actionMatches(rule.action, action, toolName)) return false;
  if (rule.resource === "*") return true;
  if (action === "bash") return commandVariants(resource).some((v) => globMatch(rule.resource, v));
  if (PATH_ACTIONS.has(action) && resource !== "") {
    const pat = foldPattern(rule.resource, ctx.platform);
    if (globMatch(pat, normalizePathFallback(resource, ctx.cwd, ctx.platform))) return true;
    if (realResource !== undefined && globMatch(realizeAllowPattern(rule.resource, ctx.platform), normalizePathFallback(realResource, ctx.cwd, ctx.platform))) {
      return true;
    }
    return false;
  }
  return globMatch(rule.resource, resource);
}

/**
 * Strict matching, used for allow rules. A compound bash command only matches a rule whose resource
 * is exactly `*`; everything else must match the whole command string.
 */
export function ruleMatchesAllow(
  rule: Rule,
  action: string,
  resource: string,
  ctx: MatchContext,
  toolName?: string,
): boolean {
  const isPath = PATH_ACTIONS.has(action) && resource !== "" && rule.resource !== "*";
  const realResource = isPath ? resolveRealTarget(resource, ctx.cwd, ctx.platform) : undefined;
  const rpat = isPath && ctx.platform === process.platform && actionMatches(rule.action, action, toolName)
    ? realizeAllowPattern(rule.resource, ctx.platform)
    : "";
  const wasm = wasmRuleMatchesAllow(rule, rpat, action, resource, ctx.cwd, ctx.platform, realResource, toolName);
  if (wasm !== undefined) return wasm;
  if (!actionMatches(rule.action, action, toolName)) return false;
  if (rule.resource === "*") return true;
  if (action === "bash") {
    if (isCompound(resource)) return false;
    return globMatch(rule.resource, resource.trim());
  }
  if (PATH_ACTIONS.has(action) && resource !== "") {
    if (realResource === undefined) return false;
    return globMatch(realizeAllowPattern(rule.resource, ctx.platform), normalizePathFallback(realResource, ctx.cwd, ctx.platform));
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
  toolName?: string,
): ConfigVerdict | undefined {
  const isPath = PATH_ACTIONS.has(action) && resource !== "";
  const realResource = isPath ? resolveRealTarget(resource, ctx.cwd, ctx.platform) : undefined;
  const realizedPatterns = rules.map((r) => {
    if (!isPath || r.resource === "*" || ctx.platform !== process.platform) return "";
    return actionMatches(r.action, action, toolName) ? realizeAllowPattern(r.resource, ctx.platform) : "";
  });
  const wasm = wasmResolveConfigRules(
    rules,
    realResource,
    realizedPatterns,
    action,
    resource,
    ctx.cwd,
    ctx.platform,
    exactAction,
    toolName,
  );
  if (wasm !== undefined) return wasm.value;
  for (const rule of rules) {
    if (rule.effect === "deny" && ruleMatchesBroad(rule, action, resource, ctx, toolName)) return { effect: "deny", rule };
  }
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i] as Rule;
    if (rule.effect === "ask" && ruleMatchesBroad(rule, action, resource, ctx, toolName)) return { effect: "ask", rule };
    if (rule.effect === "allow") {
      if (exactAction !== undefined && rule.action !== exactAction) continue;
      if (ruleMatchesAllow(rule, action, resource, ctx, exactAction !== undefined ? undefined : toolName)) {
        return { effect: "allow", rule };
      }
    }
  }
  return undefined;
}
