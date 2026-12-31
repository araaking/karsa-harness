import { randomUUID } from "node:crypto";
import type { PermissionMode } from "../config";
import type { AskPermission, GateDecision, Hooks, PermissionRequest, PermissionScope, ToolCallInfo } from "../core/hooks";
import { revealInvisible, stripTerminalControls } from "../shared/terminal-text";
import { MAX_CHECKED_COMMAND, mayPrintGitContent, redirectsGit, runsGit } from "./bash-analysis";
import { visitedFolders, type LinkedWord } from "./bash-links";
import { inspectRepoConfig, tracksNoSecrets } from "./git-inspect";
import { bringsOutsideText, type OutsideText } from "./outside";
import {
  actionAndResource,
  bashEscape,
  evaluate,
  grantKey,
  guardedWrite,
  judge,
  savedRuleFor,
  sessionGrantApplies,
  touchesRepoConfig,
  type PolicyContext,
} from "./policy";
import type { Rule } from "./rules";
import { scanBash } from "./shell-scan";
import type { RuleStore, SavedRule } from "./store";

export interface GateOptions {
  cwd: string;
  /** Extra folders a `read` may use without asking. */
  additionalCwds?: readonly string[];
  mode: "interactive" | "unattended";
  ask?: AskPermission;
  /** Explicit config rules, in config order. */
  rules: Rule[];
  /** Values of repeated `--allow` flags: a known tool name, or else a bash command prefix. */
  allow: string[];
  allowAll: boolean;
  store: RuleStore;
  irreversibleTools: ReadonlySet<string>;
  /** Tools allowed out of the box (still never if irreversible). */
  defaultAllowTools: ReadonlySet<string>;
  knownTools: ReadonlySet<string>;
  /** Tools marked read-only (allowed during plan mode). */
  readOnlyTools?: ReadonlySet<string>;
  /** Live reader for plan mode (when true, mutating calls are denied at the gate). */
  isPlanMode?: () => boolean;
  /** Live reader for the active permission posture (`strict`, `ask`, `auto-edit`, `auto`). */
  getPermissionMode?: () => PermissionMode;
  platform?: NodeJS.Platform;
  /**
   * Instruction files beyond AGENTS.md and CLAUDE.md (configured names, imported files); writes to
   * them are asked every time. Read anew for every call.
   */
  instructionFiles?: () => readonly string[];
  /**
   * The user trusts this folder. When false (the default), a git command is only allowed without a
   * prompt if the repository's own config and hooks name no program.
   */
  folderTrusted?: boolean;
  /** Tools among `defaultAllowTools` that save lasting memory: asked about once text from outside has come in. */
  lastingTools?: ReadonlySet<string>;
  /** Whether it has, shared by the gates of one session. Default: known to this gate only. */
  outsideText?: OutsideText;
  /** The configured shell of the bash tool (`[bash] shell`), when it is not the default. */
  shell?: string;
  /** An earlier gate of this conversation already saw `.git` written: start with the git allows off. */
  repoConfigTouched?: boolean;
  /** Told when this gate turns the git allows off, so that a later gate can start that way. */
  onRepoConfigTouched?: () => void;
  /** Attach unified diff previews from `call.preview()` when asking (F1-01). Default true. */
  diffPreview?: boolean;
  /** Optional emergency-stop check (F2-09). Returns a denial reason when stopped. */
  checkEstop?: (call: ToolCallInfo) => string | undefined;
  /** Optional active profile/custom mode restrictions (F2-07). */
  getCustomMode?: () => PolicyContext["customMode"];
  /** Optional pre-tool user hook runner (F2-08). May only deny, never allow. */
  preToolHook?: (call: ToolCallInfo, signal: AbortSignal) => Promise<string | undefined>;
}

/** A command that points git at another folder or repository than the one the gate can inspect. */
const OTHER_REPO = /(?:^|[\s;&|(])(?:cd|pushd)\s|\bgit\s+-C\b|--git-dir|--work-tree|\bGIT_[A-Z_]+=/;

function alwaysName(rule: SavedRule): string {
  switch (rule.kind) {
    case "bash_prefix":
      return `Always allow \`${rule.prefix}\` commands in this project`;
    case "tool_in_cwd":
      return `Always allow ${rule.tool} inside this project`;
    case "tool":
      return `Always allow the tool \`${rule.tool}\` in this project`;
    case "tool_resource":
      return `Always allow ${rule.tool} for ${rule.resource} in this project`;
  }
}

/** The same rule as data, spelled out like the name. */
function alwaysScope(rule: SavedRule): PermissionScope {
  const covered = rule.kind === "bash_prefix" ? rule.prefix : rule.kind === "tool_resource" ? rule.resource : rule.tool;
  return { kind: rule.kind, value: revealInvisible(covered) };
}

function sessionName(call: ToolCallInfo): string {
  if (call.name === "bash") return "Allow all bash commands for this session";
  const { action, resource } = actionAndResource(call);
  return action === "web" ? `Allow ${call.name} for ${resource} for this session` : `Allow ${call.name} for this session`;
}

const UNATTENDED_REASON = "needs approval, and nobody is present to give it";
const MAX_SHOWN_LINKS = 5;
const GUARDED_NOTES = {
  "agent-config": "[agent instructions or config: asked every time]",
  protected: "[.git or Karsa's data folder: asked every time]",
} as const;

const OUTSIDE_NOTE = "[lasting memory, and text from the web or an MCP server is in this session]";

/** `word -> target` for each link a question has to show. File names are data, so control characters go. */
function linkNotes(links: readonly LinkedWord[]): string[] {
  const notes = links
    .slice(0, MAX_SHOWN_LINKS)
    .map((l) => `link: ${stripTerminalControls(l.word)} -> ${stripTerminalControls(l.target ?? "(cannot be followed)")}`);
  if (links.length > MAX_SHOWN_LINKS) notes.push(`and ${links.length - MAX_SHOWN_LINKS} more links`);
  return notes;
}

/** What the policy needs besides the call, from the gate's options. */
export type PolicyInputs = Pick<
  GateOptions,
  | "cwd"
  | "additionalCwds"
  | "platform"
  | "rules"
  | "allow"
  | "allowAll"
  | "store"
  | "irreversibleTools"
  | "defaultAllowTools"
  | "knownTools"
  | "readOnlyTools"
  | "isPlanMode"
  | "getPermissionMode"
  | "instructionFiles"
  | "shell"
>;

export function policyContext(
  options: PolicyInputs,
  sessionGrants: ReadonlySet<string> = new Set(),
  repoConfigTouched = false,
): PolicyContext {
  return {
    cwd: options.cwd,
    ...(options.additionalCwds !== undefined ? { additionalCwds: options.additionalCwds } : {}),
    platform: options.platform ?? process.platform,
    rules: options.rules,
    allow: options.allow,
    allowAll: options.allowAll,
    saved: options.store.list(),
    irreversibleTools: options.irreversibleTools,
    defaultAllowTools: options.defaultAllowTools,
    knownTools: options.knownTools,
    ...(options.readOnlyTools ? { readOnlyTools: options.readOnlyTools } : {}),
    ...(options.isPlanMode?.() ? { planMode: true } : {}),
    ...(options.getPermissionMode ? { permissionMode: options.getPermissionMode() } : {}),
    ...(options.instructionFiles ? { instructionFiles: options.instructionFiles() } : {}),
    ...(options.shell !== undefined ? { shell: options.shell } : {}),
    sessionGrants,
    repoConfigTouched,
  };
}

/** Is it certain that no repository this command's git runs in tracks a secret-looking file? */
async function gitShowsNoSecrets(command: string, cwd: string): Promise<boolean> {
  const { folders, followed } = visitedFolders(command, cwd);
  if (!followed || redirectsGit(command)) return false;
  for (const folder of folders) if (!(await tracksNoSecrets(folder))) return false;
  return true;
}

/** What only a look at the repository can tell the policy about this call. */
export async function repoFacts(
  call: ToolCallInfo,
  cwd: string,
  folderTrusted?: boolean,
): Promise<Pick<PolicyContext, "repoExecConfig" | "gitContentSafe">> {
  const { action, resource } = actionAndResource(call);
  if (action !== "bash" || resource.length > MAX_CHECKED_COMMAND) return {}; // the latter is refused unread
  const runsPrograms =
    !folderTrusted && runsGit(resource) && (OTHER_REPO.test(resource) || (await inspectRepoConfig(cwd)) !== undefined);
  const showsNoSecrets = mayPrintGitContent(resource) && (await gitShowsNoSecrets(resource, cwd));
  return { ...(runsPrograms ? { repoExecConfig: true } : {}), ...(showsNoSecrets ? { gitContentSafe: true } : {}) };
}

export function createGate(options: GateOptions): Hooks["beforeToolCall"] {
  const platform = options.platform ?? process.platform;
  // Session grants live and die with this gate (one Karsa session); never persisted.
  const sessionGrants = new Set<string>();
  // Set once an allowed call may have changed a `.git` config; switches the git allows off (see PolicyContext).
  let repoConfigTouched = options.repoConfigTouched === true;
  /** The emergency stop for this call, or for the tool it really runs (`mcp_call` names another one). */
  const estopFor = (call: ToolCallInfo): string | undefined => {
    const target = judge(call, options).call;
    return options.checkEstop?.(call) ?? (target !== call ? options.checkEstop?.(target) : undefined);
  };
  const outside = options.outsideText ?? { seen: false };
  const allowed = (call: ToolCallInfo, source: "rule" | "user"): GateDecision => {
    // Asked again: a stop may have been engaged while the question was open (F2-09).
    const stopped = estopFor(call);
    if (stopped !== undefined) return { decision: "deny", source: "rule", reason: stopped };
    if (!repoConfigTouched && touchesRepoConfig(call, options.cwd, platform)) {
      repoConfigTouched = true;
      options.onRepoConfigTouched?.();
    }
    if (!outside.seen) {
      const target = judge(call, options).call;
      const { action, resource } = actionAndResource(target);
      outside.seen = bringsOutsideText(target.name, action === "bash" ? resource : undefined);
    }
    return { decision: "allow", source };
  };

  const context = (): PolicyContext => {
    const customMode = options.getCustomMode?.();
    return {
      ...policyContext(options, sessionGrants, repoConfigTouched),
      ...(customMode ? { customMode } : {}),
      ...(outside.seen && options.lastingTools ? { outsideText: true, lastingTools: options.lastingTools } : {}),
    };
  };

  /** The note of a rejected call, per batch: it answers the other calls of that model reply too. */
  const rejectionNotes = new WeakMap<object, string>();

  const sanitizeFeedback = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const cleaned = stripTerminalControls(raw).trim().slice(0, 2000);
    return cleaned === "" ? undefined : cleaned;
  };

  return async (call: ToolCallInfo, signal: AbortSignal): Promise<GateDecision> => {
    // The tool that really runs (`mcp_call` names another one): the stop and the hooks see that one.
    const target = judge(call, options).call;
    // Emergency stop check runs before every allow (F2-09).
    const estopReason = estopFor(call);
    if (estopReason !== undefined) {
      return { decision: "deny", source: "rule", reason: estopReason };
    }
    // User `pre_tool` hook may only deny (never allow) (F2-08).
    if (options.preToolHook) {
      const hookDeny = await options.preToolHook(target, signal);
      if (hookDeny !== undefined) {
        return { decision: "deny", source: "rule", reason: hookDeny };
      }
    }
    // Looked at anew for every call: the repository can change between two of them.
    const facts = await repoFacts(call, options.cwd, options.folderTrusted);
    const ctx: PolicyContext = { ...context(), ...facts };
    const verdict = evaluate(call, ctx);
    if (verdict.kind === "deny") return { decision: "deny", source: "rule", reason: verdict.reason };
    if (verdict.kind === "allow") return allowed(call, "rule");

    if (options.mode !== "interactive" || !options.ask) {
      const why = verdict.reason !== undefined ? `: ${verdict.reason}` : "";
      return { decision: "deny", source: "unattended", reason: `${UNATTENDED_REASON}${why}` };
    }
    const note = call.batch ? rejectionNotes.get(call.batch) : undefined;
    if (note !== undefined) {
      return { decision: "deny", source: "user", reason: `the user rejected this call: ${note}` };
    }

    // From here on everything (what is shown, saved and granted) is about the tool that runs.
    const judged = judge(call, ctx);
    const { action, resource } = actionAndResource(judged.call);
    const escape = action === "bash" ? bashEscape(resource, ctx) : undefined;
    const toSave = savedRuleFor(judged.call, judged.ctx);
    const grantable =
      !(verdict.kind === "ask" && verdict.byRule) && !escape?.once && sessionGrantApplies(judged.call, judged.ctx);
    const fallback = resource ? `${action}: ${resource}` : target.name;
    // Spelled out before the whitespace fold, which would turn a U+FEFF into a plain space.
    const baseSummary = call.describe?.summary ?? stripTerminalControls(revealInvisible(fallback).replace(/\s+/g, " "));
    let detail = call.describe ? call.describe.detail : revealInvisible(fallback) === baseSummary ? undefined : fallback;
    // One question covers all the files of a patch: each one is listed, preview or not.
    if (call.resources && call.resources.length > 0) {
      detail = call.resources.map((r) => stripTerminalControls(r.detail ?? r.summary)).join("\n");
    }
    const guarded = guardedWrite(judged.call, ctx);
    // Diff preview (F1-01): computed ONLY when the policy verdict is `ask`.
    if (options.diffPreview !== false && call.preview) {
      try {
        const preview = await call.preview(signal);
        if (preview && preview.diff.trim() !== "") {
          // A picker may show the detail only, so the mark of a guarded file goes there too.
          detail = [guarded ? GUARDED_NOTES[guarded] : undefined, detail, preview.diff].filter(Boolean).join("\n\n");
        }
      } catch {
        // Preview failure must never block the permission prompt.
      }
    }
    const scanNote =
      action === "bash"
        ? scanBash(resource)
            .filter((f) => f.severity === "warn")
            .map((f) => f.rule)
        : [];
    // A link hides where the command really goes: said in the summary and in the full text.
    const links = linkNotes(escape?.links ?? []);
    const summary = [
      baseSummary,
      ...(guarded ? [GUARDED_NOTES[guarded]] : []),
      ...(ctx.outsideText && ctx.lastingTools?.has(target.name) ? [OUTSIDE_NOTE] : []),
      ...(scanNote.length > 0 ? [`[shell scan: ${scanNote.join(", ")}]`] : []),
      ...(links.length > 0 ? [`[${links.join(", ")}]`] : []),
    ].join(" ");
    const fullText = links.length > 0 ? [detail ?? resource, ...links].join("\n") : detail;
    const offered: PermissionRequest["options"] = [
      { id: "allow_once", name: "Allow once", kind: "allow_once" },
      ...(toSave
        ? [{ id: "allow_always", name: alwaysName(toSave), kind: "allow_always" as const, scope: alwaysScope(toSave) }]
        : []),
      ...(grantable ? [{ id: "allow_session", name: sessionName(judged.call), kind: "allow_always" as const }] : []),
      { id: "reject_once", name: "Reject", kind: "reject_once" },
    ];
    // Every front end shows this request, so invisible and reordering characters are spelled out here.
    const request: PermissionRequest = {
      id: randomUUID(),
      toolCallId: call.id,
      tool: judged.call.name,
      summary: revealInvisible(summary),
      ...(fullText !== undefined ? { detail: revealInvisible(fullText) } : {}),
      options: offered.map((o) => ({ ...o, name: revealInvisible(o.name) })),
    };

    const outcome = await options.ask(request, signal);
    const chosen = outcome.outcome === "selected" ? request.options.find((o) => o.id === outcome.optionId) : undefined;
    if (!chosen || signal.aborted) {
      return { decision: "deny", source: "user", reason: "the request was cancelled" };
    }
    if (chosen.kind === "reject_once") {
      const feedback = sanitizeFeedback(outcome.outcome === "selected" ? outcome.feedback : undefined);
      if (feedback !== undefined) {
        if (call.batch) rejectionNotes.set(call.batch, feedback);
        return { decision: "deny", source: "user", reason: `the user rejected this call: ${feedback}` };
      }
      return { decision: "deny", source: "user", reason: "the user rejected this call" };
    }
    if (chosen.id === "allow_session") {
      if (grantable) sessionGrants.add(grantKey(judged.call));
      return allowed(call, "user");
    }
    if (chosen.kind === "allow_always" && toSave) {
      try {
        options.store.add(toSave);
      } catch {
        // Could not persist; the user's answer still applies to this call.
      }
    }
    return allowed(call, "user");
  };
}
