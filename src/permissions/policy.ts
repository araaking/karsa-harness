import { statSync } from "node:fs";
import path from "node:path";
import type { PermissionMode, ToolGroup } from "../config";
import type { ToolCallInfo } from "../core/hooks";
import type { ToolDescription } from "../core/types";
import { compileGlob } from "../shared/glob";
import {
  changesNoFile,
  clearsEstop,
  commandHasPrefix,
  extractPrefix,
  gitPrintsContent,
  hardDeny,
  isSecretPath,
  isCompound,
  isReadOnlyCommand,
  listedOperands,
  MAX_CHECKED_COMMAND,
  mayPrintGitContent,
  mentionsSecretPath,
  readOnlyOperands,
  runsGit,
  tokenize,
  writingText,
} from "./bash-analysis";
import { bashLinks, bashPaths, type LinkedWord } from "./bash-links";
import { isMcpTool } from "./outside";
import { commandBase } from "./wrappers";
import {
  guardedNames,
  isAgentConfigPath,
  isAgentConfigTarget,
  isProtected,
  isProtectedTarget,
  namesAgentConfig,
  namesProtected,
} from "./protected";
import {
  wasmCompileGlobMatch,
  wasmPolicyDecide,
  wasmPolicyEvaluateTargets,
  wasmPolicyExplain,
  wasmPolicyGuardedWrite,
  wasmPolicySavedRule,
  wasmPolicySessionGrantApplies,
  wasmPolicyTouchesRepoConfig,
  type HostFactsInput,
} from "./perms-wasm";
import { globMatch, isInsideCwd, realizeAllowPattern, resolveConfigRules, resolveRealTarget, type MatchContext, type Platform, type Rule } from "./rules";
import { savablePrefix, savedPrefixCovers } from "./saved-prefix";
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
  /** What was granted "for this session" (in memory only; see `grantKey`). Optional: none when absent. */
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
  /**
   * Set by the gate for a command whose git may print file contents, once it has seen that no repository
   * it runs in tracks a secret-looking file. Without it only an explicit allow covers such a command.
   */
  gitContentSafe?: boolean;
  /** Instruction files beyond AGENTS.md and CLAUDE.md: the configured names and the files they import. */
  instructionFiles?: readonly string[];
  /** Text from the web or an MCP server is in this session (see `outside.ts`). */
  outsideText?: boolean;
  /** Tools of `defaultAllowTools` that save what later sessions read: asked about once `outsideText` is set. */
  lastingTools?: ReadonlySet<string>;
  /** The configured shell of the bash tool. Commands are read as bash; another shell may read them differently. */
  shell?: string;
  /** Optional custom mode / profile restrictions (F2-07): narrows allowed groups and edit paths. */
  customMode?: { groups?: readonly ToolGroup[]; editGlobs?: readonly string[] };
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
export const AGENT_CONFIG_REASON =
  "it may change agent instructions or config (.agents/, AGENTS.md, CLAUDE.md, [instructions] files), which only a one-time answer or a [[permissions.rules]] entry allows";
export const PROTECTED_WRITE_REASON =
  "it may write into a .git folder or Karsa's data folder, which no session grant, saved rule or auto mode covers";
const OUTSIDE_REASON = "a file argument leads outside the working folder or to a secret file";
const GIT_CONTENT_REASON = "this prints file contents and the repository tracks secret-looking files (or they could not be listed)";

/** `action` is the tool name when the tool gave no description; `resource` is then empty. */
export function actionAndResource(call: ToolCallInfo): { action: string; resource: string } {
  return { action: call.describe?.action ?? call.name, resource: call.describe?.resource ?? "" };
}

/**
 * What a "for this session" answer covers: for a web call its resource (`web_fetch`: the host), so a yes
 * for one site never covers another; for every other tool, the tool.
 */
export function grantKey(call: ToolCallInfo): string {
  const { action, resource } = actionAndResource(call);
  return action === "web" ? `${call.name} ${resource}` : call.name;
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

type ToolSets = Pick<PolicyContext, "irreversibleTools" | "readOnlyTools" | "knownTools">;

const MCP_CALL = "mcp_call";

/** `set` with `name` in it or not. */
function withName(set: ReadonlySet<string> | undefined, name: string, member: boolean): ReadonlySet<string> {
  const out = new Set(set);
  if (member) out.add(name);
  else out.delete(name);
  return out;
}

/**
 * A wrapper call (`mcp_call`) is judged as the tool it runs: that tool's name, arguments and flags, so
 * that no answer or rule for one tool ever covers another. A wrapper that cannot say what it runs may
 * run anything, and no lasting answer covers it.
 */
export function judge<C extends ToolSets>(call: ToolCallInfo, ctx: C): { call: ToolCallInfo; ctx: C } {
  const delegate = call.describe?.delegate;
  if (!delegate) {
    if (call.name !== MCP_CALL) return { call, ctx };
    return { call, ctx: { ...ctx, irreversibleTools: withName(ctx.irreversibleTools, call.name, true) } };
  }
  const { delegate: _unwrapped, ...describe } = call.describe!;
  return {
    call: { ...call, name: delegate.name, args: delegate.args, describe },
    ctx: {
      ...ctx,
      irreversibleTools: withName(ctx.irreversibleTools, delegate.name, delegate.irreversible === true),
      readOnlyTools: withName(ctx.readOnlyTools, delegate.name, delegate.readOnly === true),
      knownTools: withName(ctx.knownTools, delegate.name, true),
    },
  };
}

/** One target of a multi-file call (`apply_patch`), as a call of its own. */
function targetOf(call: ToolCallInfo, describe: ToolDescription): ToolCallInfo {
  const { resources: _all, ...rest } = call;
  return { ...rest, describe };
}

function targetsOf(call: ToolCallInfo): ToolCallInfo[] | undefined {
  return call.resources && call.resources.length > 0 ? call.resources.map((r) => targetOf(call, r)) : undefined;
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
const APPLY_PATCH = "apply_patch";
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

type Folders = Pick<PolicyContext, "cwd" | "platform">;

/** Where a write is never covered by a shortcut: agent instructions and config, or `.git` and Karsa's data folder. */
export type GuardedWrite = "agent-config" | "protected";

function buildHostFacts(
  original: ToolCallInfo,
  ctx: PolicyContext,
  opts: {
    forExplain?: boolean;
    forSavedRule?: boolean;
    forGuardedOnly?: boolean;
    forTouchesRepo?: boolean;
  } = {},
): HostFactsInput {
  const { call, ctx: jctx } = judge(original, ctx);
  const wrapper = call === original ? undefined : original.name;
  const { action, resource } = actionAndResource(call);
  const pathApi = ctx.platform === "win32" ? path.win32 : path.posix;
  const isPath = action === "read" || WRITE_ACTIONS.has(action);
  const mode: PermissionMode = ctx.permissionMode ?? (ctx.allowAll ? "auto" : "ask");
  const isStrict = mode === "strict";
  const autoMode = (ctx.allowAll || mode === "auto") && !isStrict;

  let realCwd: string | undefined;
  let realResource: string | undefined;
  let realAdditionalCwds: (string | undefined)[] = [];
  let realizedRulePatterns: string[] = [];
  let realSavedCwds: (string | undefined)[] = [];
  let guardedBashPaths: string[] = [];
  let bashLinksList: LinkedWord[] = [];
  let bashOpFacts: { operand: string; realTarget: string | undefined; isDir: boolean }[] = [];
  let candidateAllowRealized = "";

  if (isPath) {
    realCwd = resolveRealTarget(".", ctx.cwd, ctx.platform);
    realResource = resolveRealTarget(resource, ctx.cwd, ctx.platform);
    if (action === "read" && ctx.additionalCwds) {
      realAdditionalCwds = ctx.additionalCwds.map((d) => resolveRealTarget(".", d, ctx.platform));
    }
    if (!opts.forGuardedOnly && !opts.forTouchesRepo) {
      if (resource !== "" && ctx.platform === process.platform) {
        realizedRulePatterns = ctx.rules.map((r) => {
          if (r.resource === "*") return "";
          const matchAct =
            globMatch(r.action, action) ||
            globMatch(r.action, call.name) ||
            (wrapper !== undefined && r.effect === "deny" && globMatch(r.action, wrapper));
          return matchAct ? realizeAllowPattern(r.resource, ctx.platform) : "";
        });
      }
      if (opts.forExplain && resource !== "") {
        candidateAllowRealized = realizeAllowPattern(resource, ctx.platform);
      }
      realSavedCwds = ctx.saved.map((r) =>
        r.kind === "tool_in_cwd" && r.tool === call.name ? resolveRealTarget(r.cwd, ctx.cwd, ctx.platform) : undefined,
      );
    }
  } else if (action === "bash" && resource.length <= MAX_CHECKED_COMMAND) {
    if (opts.forTouchesRepo) {
      bashLinksList = bashLinks(resource, ctx.cwd, ctx.platform);
    } else {
      const fastBlocked =
        !opts.forGuardedOnly &&
        !opts.forSavedRule &&
        (clearsEstop(resource) || hardDeny(resource) !== null || blockingFindings(resource).length > 0);
      if (!fastBlocked) {
        const written = writingText(resource);
        if (!changesNoFile(written)) {
          guardedBashPaths = bashPaths(written, ctx.cwd, ctx.platform, guardedNames(ctx.instructionFiles ?? []));
        }
        if (!opts.forGuardedOnly) {
          const needLinks =
            opts.forSavedRule ||
            (!isStrict &&
              (autoMode ||
                ctx.saved.some((r) => r.kind === "bash_prefix" && commandHasPrefix(resource, r.prefix)) ||
                ctx.sessionGrants?.has(grantKey(call))));
          if (needLinks) {
            bashLinksList = bashLinks(resource, ctx.cwd, ctx.platform);
          }
          const ops = opts.forSavedRule
            ? (listedOperands(resource) ?? [])
            : !isStrict && isReadOnlyCommand(resource) && !gitAllowWithheld(resource, jctx)
              ? (readOnlyOperands(resource) ?? [])
              : [];
          if (ops.length > 0) {
            realCwd = resolveRealTarget(".", ctx.cwd, ctx.platform);
            realAdditionalCwds = (ctx.additionalCwds ?? []).map((d) => resolveRealTarget(".", d, ctx.platform));
            const checkDir = !opts.forSavedRule && tokenize(resource)?.[0] === "rg";
            bashOpFacts = ops.map((op) => ({
              operand: op,
              realTarget: resolveRealTarget(op, ctx.cwd, ctx.platform),
              isDir: checkDir ? isFolder(pathApi.resolve(ctx.cwd, op)) : false,
            }));
          }
        }
      }
    }
  }

  return {
    realCwd,
    realResource,
    realAdditionalCwds,
    realizedRulePatterns,
    realSavedCwds,
    guardedBashPaths,
    bashLinks: bashLinksList,
    bashOpFacts,
    candidateAllowRealized,
  };
}

function emptyPolicyContext(cwd: string, platform: Platform, instructionFiles: readonly string[] = []): PolicyContext {
  const none = new Set<string>();
  return {
    cwd,
    platform,
    rules: [],
    allow: [],
    allowAll: false,
    saved: [],
    irreversibleTools: none,
    defaultAllowTools: none,
    knownTools: none,
    instructionFiles,
  };
}

/**
 * Which of these this call may write into. A bash command counts when it names such a path (through a
 * pattern or a link too) and some part of it may change files. Agent config, the stricter of the two
 * (no `--allow` flag opens it either), wins when both apply.
 */
export function guardedWrite(call: ToolCallInfo, ctx: Folders & Pick<PolicyContext, "instructionFiles">): GuardedWrite | undefined {
  const targets = targetsOf(call);
  if (targets) {
    const found = targets.map((t) => guardedWrite(t, ctx));
    return found.find((g) => g === "agent-config") ?? found.find((g) => g !== undefined);
  }
  const fullCtx = emptyPolicyContext(ctx.cwd, ctx.platform, ctx.instructionFiles ?? []);
  const wasm = wasmPolicyGuardedWrite(call, fullCtx, buildHostFacts(call, fullCtx, { forGuardedOnly: true }));
  if (wasm !== undefined) return wasm.value;
  return guardedWriteFallback(call, ctx);
}

function guardedWriteFallback(call: ToolCallInfo, ctx: Folders & Pick<PolicyContext, "instructionFiles">): GuardedWrite | undefined {
  const targets = targetsOf(call);
  if (targets) {
    const found = targets.map((t) => guardedWriteFallback(t, ctx));
    return found.find((g) => g === "agent-config") ?? found.find((g) => g !== undefined);
  }
  const { action, resource } = actionAndResource(call);
  const { cwd, platform, instructionFiles: names = [] } = ctx;
  if (WRITE_ACTIONS.has(action)) {
    if (isAgentConfigTarget(resource, cwd, platform, names)) return "agent-config";
    return isProtectedTarget(resource, cwd, platform) ? "protected" : undefined;
  }
  if (action !== "bash") return undefined;
  const written = writingText(resource);
  if (changesNoFile(written)) return undefined;
  const paths = bashPaths(written, cwd, platform, guardedNames(names));
  if (paths.some((file) => namesAgentConfig(file, cwd, platform, names))) return "agent-config";
  return paths.some((file) => namesProtected(file, cwd, platform)) ? "protected" : undefined;
}

const endsAtSecret = (link: LinkedWord): boolean => link.target === undefined || isSecretPath(link.target);

/**
 * Why this bash command reaches a secret: what auto mode, a saved prefix and a session grant never
 * cover. Only an explicit `--allow` or config rule does.
 */
function secretReach(resource: string, ctx: Partial<Folders> & Pick<PolicyContext, "gitContentSafe">): string | undefined {
  if (mentionsSecretPath(resource)) return "the command names a secret file";
  const { cwd, platform } = ctx;
  if (cwd !== undefined && platform !== undefined) {
    if (bashLinks(resource, cwd, platform).some(endsAtSecret)) return "the command reaches a secret file through a link";
  }
  return ctx.gitContentSafe !== true && mayPrintGitContent(resource) ? GIT_CONTENT_REASON : undefined;
}

/**
 * What a question about this bash command has to show and limit: the links that lead to a secret file,
 * or (for a command on the built-in list) out of the working folders. `once` is set when an operand
 * leads there at all, so that no lasting answer is offered.
 */
export function bashEscape(resource: string, ctx: PolicyContext): { once: boolean; links: LinkedWord[] } {
  const operands = listedOperands(resource) ?? [];
  const roots = [ctx.cwd, ...(ctx.additionalCwds ?? [])];
  const leaves = (target: string): boolean => !roots.some((root) => isInsideCwd(target, root, ctx.platform));
  const links = bashLinks(resource, ctx.cwd, ctx.platform).filter(
    (link) => endsAtSecret(link) || (operands.includes(link.source) && leaves(link.target as string)),
  );
  return { once: links.length > 0 || operandsEscape(operands, ctx), links };
}

function matchesSaved(rule: SavedRule, call: ToolCallInfo, action: string, resource: string, ctx: PolicyContext): boolean {
  if (isGuardedSkillCall(call)) return false; // a saved "always skill_manage" from a patch must not cover deletes
  if (call.describe?.destructive) return false; // nor does any saved rule cover removing a file
  switch (rule.kind) {
    case "bash_prefix":
      if (action !== "bash" || !commandHasPrefix(resource, rule.prefix)) return false;
      // The costlier looks, only for a rule that would otherwise cover the command.
      return !gitAllowWithheld(resource, ctx) && secretReach(resource, ctx) === undefined;
    case "tool":
      // A saved whole-tool allow must never cover bash (it would allow compound commands) or irreversible tools.
      // Nor a web call: its answers are kept per host (`tool_resource`).
      return rule.tool === call.name && action !== "bash" && action !== "web" && !ctx.irreversibleTools.has(call.name);
    case "tool_resource":
      return rule.tool === call.name && action === "web" && rule.resource === resource && !ctx.irreversibleTools.has(call.name);
    case "tool_in_cwd": {
      // `apply_patch` judges each of its targets as a `write` or an `edit`, never a secret one.
      const patched = call.name === APPLY_PATCH && WRITE_ACTIONS.has(action);
      if (rule.tool !== call.name || (action !== call.name && !patched)) return false;
      if (patched && targetIsSecret(resource, ctx.cwd, ctx.platform)) return false;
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

function isFolder(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Do the words a command reads lead, through links too, to a secret file or out of the working folders? */
function operandsEscape(ops: readonly string[], ctx: PolicyContext, noFolders = false): boolean {
  const api = ctx.platform === "win32" ? path.win32 : path.posix;
  const roots = [ctx.cwd, ...(ctx.additionalCwds ?? [])];
  return ops.some((op) => {
    const full = api.resolve(ctx.cwd, op);
    if (targetIsSecret(op, ctx.cwd, ctx.platform) || !roots.some((root) => isInsideCwd(full, root, ctx.platform))) return true;
    return noFolders && isFolder(full);
  });
}

/** Why the built-in read-only allow is withheld from a command that its text alone would pass. */
function readWithheld(resource: string, ctx: PolicyContext): string | undefined {
  const operands = readOnlyOperands(resource);
  if (operands === undefined) return undefined;
  if (gitPrintsContent(resource) && ctx.gitContentSafe !== true) return GIT_CONTENT_REASON;
  // `rg` walks a folder even when its name looks like a file, and prints whatever it finds there.
  return operandsEscape(operands, ctx, tokenize(resource)?.[0] === "rg") ? OUTSIDE_REASON : undefined;
}

/** Whether a session grant for this tool may cover this call (the grant itself is checked by the caller). */
export function sessionGrantApplies(
  call: ToolCallInfo,
  ctx: Pick<PolicyContext, "irreversibleTools" | "repoExecConfig" | "gitContentSafe" | "instructionFiles"> & Partial<Folders>,
): boolean {
  const targets = targetsOf(call);
  if (targets) return targets.every((t) => sessionGrantApplies(t, ctx));
  const { cwd, platform, instructionFiles = [] } = ctx;
  if (cwd !== undefined && platform !== undefined) {
    const fullCtx: PolicyContext = {
      ...emptyPolicyContext(cwd, platform, instructionFiles),
      irreversibleTools: ctx.irreversibleTools,
      ...(ctx.repoExecConfig !== undefined ? { repoExecConfig: ctx.repoExecConfig } : {}),
      ...(ctx.gitContentSafe !== undefined ? { gitContentSafe: ctx.gitContentSafe } : {}),
    };
    const host = buildHostFacts(call, fullCtx, { forGuardedOnly: true });
    const { action, resource } = actionAndResource(call);
    if (action === "bash" && resource.length <= MAX_CHECKED_COMMAND && !hasScanFindings(resource)) {
      host.bashLinks = bashLinks(resource, cwd, platform);
    }
    const wasm = wasmPolicySessionGrantApplies(call, fullCtx, host);
    if (wasm !== undefined) return wasm;
  }
  if (ctx.irreversibleTools.has(call.name)) return false;
  if (isGuardedSkillCall(call) || call.describe?.destructive) return false;
  const { action, resource } = actionAndResource(call);
  if (cwd !== undefined && platform !== undefined) {
    if (guardedWriteFallback(call, { cwd, platform, instructionFiles }) !== undefined) return false;
  } else if (WRITE_ACTIONS.has(action) && (isAgentConfigPath(resource, instructionFiles) || isProtected(resource))) return false;
  if (action === "bash" && hasScanFindings(resource)) return false; // suspicious shapes are confirmed one by one
  if (action === "bash") return secretReach(resource, ctx) === undefined && !(ctx.repoExecConfig && runsGit(resource));
  if (action === "read" || action === "write" || action === "edit") {
    return cwd !== undefined && platform !== undefined ? !targetIsSecret(resource, cwd, platform) : !isSecretPath(resource);
  }
  return true;
}

const allow = (step: "explicit" | "saved" | "session" | "builtin"): Verdict => ({ kind: "allow", step });
const deny = (reason: string): Verdict => ({ kind: "deny", reason });

/**
 * The context without the shortcuts that may not cover this call, and why the question is back because
 * of it. Done here, in front of both kernels, so that rules saved by older versions count too:
 *  - a saved bash prefix that matches a command able to run any program;
 *  - auto mode and "always in this folder", for a file tool aimed at a secret file;
 *  - the default allow of a tool that saves lasting memory, once text from outside is in the session.
 */
function withoutOverreach(original: ToolCallInfo, ctx: PolicyContext): { ctx: PolicyContext; why?: string } {
  const { call } = judge(original, ctx);
  const { action, resource } = actionAndResource(call);
  if (action === "bash" && resource.length <= MAX_CHECKED_COMMAND) {
    const drops = (r: SavedRule): boolean =>
      r.kind === "bash_prefix" && commandHasPrefix(resource, r.prefix) && !savedPrefixCovers(r.prefix, resource);
    const dropped = ctx.saved.find(drops);
    if (dropped?.kind !== "bash_prefix") return { ctx };
    return {
      ctx: { ...ctx, saved: ctx.saved.filter((r) => !drops(r)) },
      why: `the saved "always" answer for \`${dropped.prefix}\` does not cover a command that can run any other program; allow it with --allow ${JSON.stringify(dropped.prefix)} or a [[permissions.rules]] entry for bash`,
    };
  }
  if (ctx.outsideText && ctx.lastingTools?.has(call.name) && ctx.defaultAllowTools.has(call.name)) {
    return {
      ctx: { ...ctx, defaultAllowTools: withName(ctx.defaultAllowTools, call.name, false) },
      why: `this saves lasting memory, and text from the web or an MCP server is in this session; allow it with --allow ${call.name} or a [[permissions.rules]] entry`,
    };
  }
  if (action !== "read" && !WRITE_ACTIONS.has(action)) return { ctx };
  const auto = ctx.permissionMode === "auto" || (ctx.allowAll && ctx.permissionMode !== "strict");
  const inFolder = ctx.saved.some((r) => r.kind === "tool_in_cwd" && r.tool === call.name);
  if ((!auto && !inFolder) || !targetIsSecret(resource, ctx.cwd, ctx.platform)) return { ctx };
  return {
    ctx: {
      ...ctx,
      saved: ctx.saved.filter((r) => r.kind !== "tool_in_cwd"),
      ...(auto ? { allowAll: false, permissionMode: "ask" as const } : {}),
    },
    why: `this is a secret file, which auto mode and "always" answers for a folder do not cover; allow it with --allow ${call.name} or a [[permissions.rules]] entry`,
  };
}

/** A question that a shortcut used to spare says why it is back (an unattended run only sees this). */
function sayWhy<V extends Verdict>(verdict: V, why: string | undefined): V {
  if (why === undefined || verdict.kind !== "ask" || verdict.byRule || verdict.reason !== undefined) return verdict;
  return { ...verdict, reason: why };
}

const BASH_LIKE: ReadonlySet<string> = new Set(["bash", "sh", "dash", "ash"]);
/** Close enough to bash, except that a bare `(…)` runs a command in them (fish, zsh glob qualifiers). */
const PAREN_SHELLS: ReadonlySet<string> = new Set(["zsh", "fish", "ksh", "mksh"]);

/** Takes back an allow that rests on reading the command as bash would, when another shell runs it. */
function forShell<V extends Verdict>(verdict: V, original: ToolCallInfo, ctx: PolicyContext): V | Verdict {
  if (ctx.shell === undefined || verdict.kind !== "allow" || (verdict.step !== "builtin" && verdict.step !== "saved")) return verdict;
  const { action, resource } = actionAndResource(judge(original, ctx).call);
  if (action !== "bash") return verdict;
  const name = commandBase(ctx.shell.replace(/\\/g, "/"));
  if (BASH_LIKE.has(name) || (PAREN_SHELLS.has(name) && !resource.includes("("))) return verdict;
  return { kind: "ask", reason: `the configured shell (${name}) may read this command differently from bash, which the check assumes` };
}

/** Evaluates the decision order of PLAN.md "Izin" (first match wins) and says which step decided. */
export function decide(original: ToolCallInfo, given: PolicyContext): Decision {
  const { ctx: context, why } = withoutOverreach(original, given);
  const { action, resource } = actionAndResource(judge(original, context).call);
  if (action === "bash" && resource.length > MAX_CHECKED_COMMAND) {
    const tooLong = `this command is too long to be checked (${resource.length} characters, at most ${MAX_CHECKED_COMMAND}); write long text with the write tool, or split the command`;
    return { step: "hard-deny", verdict: deny(tooLong) };
  }
  const decision = wasmPolicyDecide(original, context, buildHostFacts(original, context)) ?? decideFallback(original, context);
  const verdict = forShell(sayWhy(decision.verdict, why), original, context);
  return verdict.kind === decision.verdict.kind ? { ...decision, verdict } : { step: "default", verdict };
}

function decideFallback(original: ToolCallInfo, context: PolicyContext): Decision {
  const { call, ctx } = judge(original, context);
  const wrapper = call === original ? undefined : original.name;
  const { action, resource } = actionAndResource(call);
  const irreversible = ctx.irreversibleTools.has(call.name);
  const match: MatchContext = { cwd: ctx.cwd, platform: ctx.platform };

  // 0. A command too long to analyse is refused before anything looks at it.
  if (action === "bash" && resource.length > MAX_CHECKED_COMMAND) {
    const why = `this command is too long to be checked (${resource.length} characters, at most ${MAX_CHECKED_COMMAND}); write long text with the write tool, or split the command`;
    return { step: "hard-deny", verdict: deny(why) };
  }

  // 1. Hard deny, then the shell scan's blocking findings (download-and-run shapes and
  // redirections onto secret files). A block wins over every allow below, config included.
  if (action === "bash") {
    // Only the user lifts an emergency stop (F2-09); no rule, flag or mode covers it.
    if (clearsEstop(resource)) {
      const why = "only the user may lift an emergency stop, with `karsa estop resume` in their own terminal";
      return { step: "hard-deny", verdict: deny(why) };
    }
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
      (action === "job" && resource !== "kill") || // looking at this session's own background jobs
      (action === "bash" && isReadOnlyCommand(resource) && !(ctx.repoExecConfig && runsGit(resource)));
    if (!allowedInPlan) return { step: "plan-mode", verdict: deny(PLAN_MODE_DENY_REASON) };
  }

  // 1c. Custom mode / agent profile restrictions (F2-07): only ever narrows parent permissions.
  if (ctx.customMode) {
    const cm = ctx.customMode;
    if (cm.groups) {
      const groupOf =
        action === "read"
          ? "read"
          : WRITE_ACTIONS.has(action)
            ? "edit"
            : action === "bash"
              ? "command"
              : isMcpTool(call.name)
                ? "mcp"
                : undefined;
      if (groupOf && !cm.groups.includes(groupOf)) {
        return { step: "plan-mode", verdict: deny(`not allowed in the current mode/profile (group "${groupOf}" is disabled)`) };
      }
    }
    // `edit_globs` (an empty list included) would mean nothing if a shell or an MCP tool could write anywhere.
    if (cm.editGlobs) {
      if (action === "bash" && !isReadOnlyCommand(resource)) {
        return { step: "plan-mode", verdict: deny("only read-only shell commands run while edit_globs limits editing") };
      }
      if ((call.name.startsWith("mcp__") || call.name === "mcp_call") && !ctx.readOnlyTools?.has(call.name)) {
        return { step: "plan-mode", verdict: deny("only read-only MCP tools run while edit_globs limits editing") };
      }
    }
    if (cm.editGlobs && WRITE_ACTIONS.has(action)) {
      const real = resolveRealTarget(resource, ctx.cwd, ctx.platform);
      const base = resolveRealTarget(ctx.cwd, ctx.cwd, ctx.platform) ?? ctx.cwd;
      const api = ctx.platform === "win32" ? path.win32 : path.posix;
      const rel = real ? api.relative(base, real).replace(/\\/g, "/") : "";
      const matchers = cm.editGlobs.map((g) => (text: string) => wasmCompileGlobMatch(g, text) ?? compileGlob(g)(text));
      if (!real || rel.startsWith("..") || !matchers.some((m) => m(rel))) {
        return { step: "plan-mode", verdict: deny(`edit outside allowed edit_globs for the current mode/profile (${resource})`) };
      }
    }
  }

  // 2 and 3 (config part). Deny rules first; then the last matching allow/ask rule. Removing a file takes
  // an allow rule that names the tool itself (a rule for edits does not), and a deny on a wrapper holds.
  const rules = call.describe?.destructive ? ctx.rules.filter((r) => r.effect !== "allow" || r.action === call.name) : ctx.rules;
  const wrapperDenied = wrapper
    ? resolveConfigRules(ctx.rules.filter((r) => r.effect === "deny"), action, resource, match, undefined, wrapper)
    : undefined;
  const configVerdict =
    wrapperDenied ?? resolveConfigRules(rules, action, resource, match, irreversible ? call.name : undefined, call.name);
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
  // auto covers it; an explicit tool allow or config rule still can. Only a config rule, not a flag,
  // opens a change to agent config.)
  const guarded = guardedWriteFallback(call, ctx);
  const agentConfig = guarded === "agent-config";
  if (!agentConfig && ctx.allow.some((v) => matchesAllowFlag(v, call, action, resource, ctx))) {
    return { step: "allow-flag", verdict: allow("explicit") };
  }
  // auto / --allow-all does not cover a write into `.git/`, Karsa's data folder or agent config, nor a
  // command that reaches a secret file: those always ask.
  const protectedWrite = guarded !== undefined;
  const auto = (ctx.allowAll || mode === "auto") && !isStrict;
  const secretCommand = auto && action === "bash" ? secretReach(resource, ctx) : undefined;
  if (auto && !irreversible && !isGuardedSkillCall(call) && !protectedWrite && !secretCommand) {
    return { step: "mode", verdict: allow("explicit") };
  }

  // 4. Saved "always" rules. Skipped in `strict` mode; warned bash shapes never ride on saved prefixes.
  const scanFlagged = action === "bash" && hasScanFindings(resource);
  if (!isStrict && !scanFlagged && !protectedWrite && ctx.saved.some((r) => matchesSaved(r, call, action, resource, ctx))) {
    return { step: "saved-rule", verdict: allow("saved") };
  }

  // 5. Session grants ("allow this tool for the rest of this session"). Skipped in `strict` mode.
  if (!isStrict && ctx.sessionGrants?.has(grantKey(call)) && sessionGrantAppliesFallback(call, ctx)) {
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
    !call.describe?.destructive &&
    !protectedWrite &&
    !targetIsSecret(resource, ctx.cwd, ctx.platform) &&
    isInsideCwd(resource, ctx.cwd, ctx.platform)
  ) {
    return { step: "mode", verdict: allow("builtin") };
  }
  let withheld: string | undefined;
  if (!isStrict && action === "bash" && isReadOnlyCommand(resource) && !gitAllowWithheld(resource, ctx)) {
    withheld = readWithheld(resource, ctx);
    if (withheld === undefined) return { step: "built-in", verdict: allow("builtin") };
  }
  if (ctx.defaultAllowTools.has(call.name) && !irreversible) return { step: "default-tool", verdict: allow("builtin") };

  // 7. Ask.
  let reason = withheld;
  // First: the hints below name `--allow`, which does not open these.
  if (agentConfig) reason = AGENT_CONFIG_REASON;
  else if (action === "bash" && ctx.repoExecConfig && runsGit(resource)) reason = REPO_EXEC_REASON;
  else if (secretCommand !== undefined) {
    const prefix = extractPrefix(resource);
    reason = `${secretCommand}, which auto mode does not cover; allow it with ${prefix && !isCompound(resource) ? `--allow "${prefix.join(" ")}" or ` : ""}a [[permissions.rules]] entry for bash`;
  } else if (action === "bash" && protectedWrite) reason = PROTECTED_WRITE_REASON;
  return { step: "default", verdict: { kind: "ask", ...(reason !== undefined ? { reason } : {}) } };
}

function sessionGrantAppliesFallback(
  call: ToolCallInfo,
  ctx: Pick<PolicyContext, "irreversibleTools" | "repoExecConfig" | "gitContentSafe" | "instructionFiles"> & Partial<Folders>,
): boolean {
  const targets = targetsOf(call);
  if (targets) return targets.every((t) => sessionGrantAppliesFallback(t, ctx));
  if (ctx.irreversibleTools.has(call.name)) return false;
  if (isGuardedSkillCall(call) || call.describe?.destructive) return false;
  const { action, resource } = actionAndResource(call);
  const { cwd, platform, instructionFiles = [] } = ctx;
  if (cwd !== undefined && platform !== undefined) {
    if (guardedWriteFallback(call, { cwd, platform, instructionFiles }) !== undefined) return false;
  } else if (WRITE_ACTIONS.has(action) && (isAgentConfigPath(resource, instructionFiles) || isProtected(resource))) return false;
  if (action === "bash" && hasScanFindings(resource)) return false;
  if (action === "bash") return secretReach(resource, ctx) === undefined && !(ctx.repoExecConfig && runsGit(resource));
  if (action === "read" || action === "write" || action === "edit") {
    return cwd !== undefined && platform !== undefined ? !targetIsSecret(resource, cwd, platform) : !isSecretPath(resource);
  }
  return true;
}

/** `withoutOverreach` for every target of the call: one that takes a shortcut away takes it from the whole call. */
function coveringTargets(call: ToolCallInfo, given: PolicyContext): { ctx: PolicyContext; why?: string } {
  let ctx = given;
  let why: string | undefined;
  for (const target of targetsOf(call) ?? [call]) {
    const next = withoutOverreach(target, ctx);
    ctx = next.ctx;
    why ??= next.why;
  }
  return { ctx, ...(why !== undefined ? { why } : {}) };
}

export function evaluate(call: ToolCallInfo, given: PolicyContext): Verdict {
  const targets = targetsOf(call);
  if (!targets) return decide(call, given).verdict;
  const { ctx, why } = coveringTargets(call, given);
  const hostFacts = targets.map((t) => buildHostFacts(t, ctx));
  return sayWhy(wasmPolicyEvaluateTargets(targets, ctx, hostFacts) ?? evaluateFallback(call, ctx), why);
}

function evaluateFallback(call: ToolCallInfo, ctx: PolicyContext): Verdict {
  const targets = targetsOf(call);
  if (!targets) return decideFallback(call, ctx).verdict;
  // Every target of a multi-file call is judged, and the strictest answer is the call's.
  const verdicts = targets.map((t) => decideFallback(t, ctx).verdict);
  const denied = verdicts.find((v) => v.kind === "deny");
  if (denied) return denied;
  const asks = verdicts.filter((v) => v.kind === "ask");
  if (asks.length > 0) {
    const reason = (asks.find((v) => v.reason === AGENT_CONFIG_REASON) ?? asks.find((v) => v.reason !== undefined))?.reason;
    return {
      kind: "ask",
      ...(asks.some((v) => v.byRule) ? { byRule: true as const } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  return verdicts.find((v) => v.kind === "allow" && v.step !== "builtin") ?? verdicts[0]!;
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
  const { name } = judge(call, ctx).call;
  const allowed = (next: PolicyContext): boolean => evaluateFallback(call, next).kind === "allow";
  const prefix = action === "bash" && !isCompound(resource) ? extractPrefix(resource)?.join(" ") : undefined;
  const flag = action === "bash" ? prefix : name;
  if (flag !== undefined && allowed({ ...ctx, allow: [...ctx.allow, flag] })) return `--allow ${JSON.stringify(flag)}`;
  // A compound command only matches a rule whose resource is exactly `*`.
  const resources = action === "bash" && isCompound(resource) ? ["*"] : [resource || "*", "*"];
  for (const r of resources) {
    const rule: Rule = { action: action === "bash" ? action : name, resource: r, effect: "allow" };
    if (allowed({ ...ctx, rules: [...ctx.rules, rule] })) return ruleText(rule);
  }
  return undefined;
}

/** What the gate would decide for this call, which step decided, and how to allow it. */
export function explain(call: ToolCallInfo, given: PolicyContext): Explanation {
  const { ctx, why } = coveringTargets(call, given);
  const explained = explainCall(call, ctx);
  const verdict = forShell(sayWhy(explained.verdict, why), call, ctx);
  if (verdict.kind === explained.verdict.kind) return { ...explained, verdict };
  const allowWith = howToAllow(call, ctx, { step: "default", verdict });
  return { step: "default", verdict, ...(allowWith !== undefined ? { allowWith } : {}) };
}

function explainCall(call: ToolCallInfo, ctx: PolicyContext): Explanation {
  const targets = targetsOf(call) ?? [];
  const host = buildHostFacts(call, ctx, { forExplain: true });
  const targetHosts = targets.map((t) => buildHostFacts(t, ctx, { forExplain: true }));
  const wasm = wasmPolicyExplain(call, targets, ctx, host, targetHosts);
  if (wasm !== undefined) return wasm;
  const decision = decideFallback(call, ctx);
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
  const rule = derivedRule(call, ctx);
  // Such a rule never covers a secret file, so it is not offered for one.
  if (rule?.kind === "tool_in_cwd" && targetIsSecret(actionAndResource(call).resource, ctx.cwd, ctx.platform)) return null;
  if (rule?.kind !== "bash_prefix") return rule;
  const prefix = savablePrefix(rule.prefix, actionAndResource(call).resource);
  return prefix === null ? null : { kind: "bash_prefix", prefix };
}

function derivedRule(call: ToolCallInfo, ctx: PolicyContext): SavedRule | null {
  const targets = targetsOf(call);
  if (targets) {
    // Offered only when one rule covers every file of the patch.
    const rules = targets.map((t) => derivedRule(t, ctx));
    return rules.every((r) => r !== null) ? rules[0]! : null;
  }
  const wasm = wasmPolicySavedRule(call, ctx, buildHostFacts(call, ctx, { forSavedRule: true }));
  if (wasm !== undefined) return wasm.value;
  const { action, resource } = actionAndResource(call);
  if (ctx.irreversibleTools.has(call.name)) return null;
  if (isGuardedSkillCall(call) || call.describe?.destructive) return null; // never offered: a delete is confirmed every time
  if (guardedWriteFallback(call, ctx) !== undefined) return null; // nor for `.git`, Karsa's data folder or agent config
  if (action === "bash" && hasScanFindings(resource)) return null; // never offered for scanned shapes
  if (action === "bash") {
    // A saved prefix never covers these, so it is not offered.
    if (isCompound(resource) || secretReach(resource, ctx) !== undefined || gitAllowWithheld(resource, ctx)) return null;
    if (bashEscape(resource, ctx).once) return null;
    const prefix = extractPrefix(resource);
    return prefix ? { kind: "bash_prefix", prefix: prefix.join(" ") } : null;
  }
  if (action === "read") return null;
  if (action === "web") return resource ? { kind: "tool_resource", tool: call.name, resource } : null;
  if (call.name === APPLY_PATCH && targetIsSecret(resource, ctx.cwd, ctx.platform)) return null;
  if (action === "write" || action === "edit") return { kind: "tool_in_cwd", tool: call.name, cwd: ctx.cwd };
  return { kind: "tool", tool: call.name };
}

/** Does an allowed call put the repo config at risk (a write into `.git/`, `git config`, …)? The gate uses it to set `repoConfigTouched`. */
export function touchesRepoConfig(call: ToolCallInfo, cwd: string, platform: Platform): boolean {
  const targets = targetsOf(call);
  if (targets) return targets.some((t) => touchesRepoConfig(t, cwd, platform));
  const fullCtx = emptyPolicyContext(cwd, platform);
  const wasm = wasmPolicyTouchesRepoConfig(call, cwd, platform, buildHostFacts(call, fullCtx, { forTouchesRepo: true }));
  if (wasm !== undefined) return wasm;
  const { action, resource } = actionAndResource(call);
  if (WRITE_ACTIONS.has(action)) return isProtectedTarget(resource, cwd, platform);
  if (action !== "bash") return false;
  if (/\bgit\s+(?:-\S+\s+)*config\b|\bGIT_CONFIG|--git-dir/.test(resource)) return true;
  if (resource.split(/[\s;&|<>()'"`=]+/).some((w) => w !== "" && isProtected(w))) return true;
  return bashLinks(resource, cwd, platform).some((link) => link.target !== undefined && isProtected(link.target));
}
