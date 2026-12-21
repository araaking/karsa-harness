import { randomUUID } from "node:crypto";
import type { PermissionMode } from "../config";
import type { AskPermission, GateDecision, Hooks, PermissionRequest, ToolCallInfo } from "../core/hooks";
import { stripTerminalControls } from "../shared/terminal-text";
import { runsGit } from "./bash-analysis";
import { inspectRepoConfig } from "./git-inspect";
import { actionAndResource, evaluate, savedRuleFor, sessionGrantApplies, touchesRepoConfig, type PolicyContext } from "./policy";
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
   * The user trusts this folder. When false (the default), a git command is only allowed without a
   * prompt if the repository's own config and hooks name no program.
   */
  folderTrusted?: boolean;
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
  }
}

function sessionName(tool: string): string {
  return tool === "bash" ? "Allow all bash commands for this session" : `Allow ${tool} for this session`;
}

const UNATTENDED_REASON = "needs approval, and nobody is present to give it";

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
    sessionGrants,
    repoConfigTouched,
  };
}

/** The value of `PolicyContext.repoExecConfig` for this call. */
export async function repoMayRunPrograms(call: ToolCallInfo, cwd: string, folderTrusted?: boolean): Promise<boolean> {
  if (folderTrusted) return false;
  const { action, resource } = actionAndResource(call);
  if (action !== "bash" || !runsGit(resource)) return false;
  return OTHER_REPO.test(resource) || (await inspectRepoConfig(cwd)) !== undefined;
}

export function createGate(options: GateOptions): Hooks["beforeToolCall"] {
  const platform = options.platform ?? process.platform;
  // Session grants live and die with this gate (one Karsa session); never persisted.
  const sessionGrants = new Set<string>();
  // Set once an allowed call may have changed a `.git` config; switches the git allows off (see PolicyContext).
  let repoConfigTouched = false;
  const allowed = (call: ToolCallInfo, source: "rule" | "user"): GateDecision => {
    if (!repoConfigTouched && touchesRepoConfig(call, options.cwd, platform)) repoConfigTouched = true;
    return { decision: "allow", source };
  };

  const context = (): PolicyContext => policyContext(options, sessionGrants, repoConfigTouched);

  return async (call: ToolCallInfo, signal: AbortSignal): Promise<GateDecision> => {
    // Looked at anew for every call: the repository can change between two of them.
    const unsafeRepo = await repoMayRunPrograms(call, options.cwd, options.folderTrusted);
    const ctx: PolicyContext = { ...context(), ...(unsafeRepo ? { repoExecConfig: true } : {}) };
    const verdict = evaluate(call, ctx);
    if (verdict.kind === "deny") return { decision: "deny", source: "rule", reason: verdict.reason };
    if (verdict.kind === "allow") return allowed(call, "rule");

    if (options.mode !== "interactive" || !options.ask) {
      const why = verdict.reason !== undefined ? `: ${verdict.reason}` : "";
      return { decision: "deny", source: "unattended", reason: `${UNATTENDED_REASON}${why}` };
    }

    const toSave = savedRuleFor(call, ctx);
    const grantable = !(verdict.kind === "ask" && verdict.byRule) && sessionGrantApplies(call, ctx);
    const { action, resource } = actionAndResource(call);
    const fallback = resource ? `${action}: ${resource}` : call.name;
    const baseSummary = call.describe?.summary ?? stripTerminalControls(fallback.replace(/\s+/g, " "));
    const detail = call.describe ? call.describe.detail : fallback === baseSummary ? undefined : fallback;
    const scanNote =
      action === "bash"
        ? scanBash(resource)
            .filter((f) => f.severity === "warn")
            .map((f) => f.rule)
        : [];
    const request: PermissionRequest = {
      id: randomUUID(),
      toolCallId: call.id,
      tool: call.name,
      summary: scanNote.length > 0 ? `${baseSummary} [shell scan: ${scanNote.join(", ")}]` : baseSummary,
      ...(detail !== undefined ? { detail } : {}),
      options: [
        { id: "allow_once", name: "Allow once", kind: "allow_once" },
        ...(toSave ? [{ id: "allow_always", name: alwaysName(toSave), kind: "allow_always" as const }] : []),
        ...(grantable ? [{ id: "allow_session", name: sessionName(call.name), kind: "allow_always" as const }] : []),
        { id: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    };

    const outcome = await options.ask(request, signal);
    const chosen = outcome.outcome === "selected" ? request.options.find((o) => o.id === outcome.optionId) : undefined;
    if (!chosen || signal.aborted) {
      return { decision: "deny", source: "user", reason: "the request was cancelled" };
    }
    if (chosen.kind === "reject_once") {
      return { decision: "deny", source: "user", reason: "the user rejected this call" };
    }
    if (chosen.id === "allow_session") {
      if (grantable) sessionGrants.add(call.name);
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
