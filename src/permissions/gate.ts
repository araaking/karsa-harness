import { randomUUID } from "node:crypto";
import type { PermissionMode } from "../config";
import type { AskPermission, GateDecision, Hooks, PermissionRequest, ToolCallInfo } from "../core/hooks";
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
}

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

  const context = (): PolicyContext => ({
    cwd: options.cwd,
    ...(options.additionalCwds !== undefined ? { additionalCwds: options.additionalCwds } : {}),
    platform,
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
  });

  return async (call: ToolCallInfo, signal: AbortSignal): Promise<GateDecision> => {
    const ctx = context();
    const verdict = evaluate(call, ctx);
    if (verdict.kind === "deny") return { decision: "deny", source: "rule", reason: verdict.reason };
    if (verdict.kind === "allow") return allowed(call, "rule");

    if (options.mode !== "interactive" || !options.ask) {
      return { decision: "deny", source: "unattended", reason: UNATTENDED_REASON };
    }

    const toSave = savedRuleFor(call, ctx);
    const grantable = !(verdict.kind === "ask" && verdict.byRule) && sessionGrantApplies(call, ctx);
    const { action, resource } = actionAndResource(call);
    const baseSummary = call.describe?.summary ?? (resource ? `${action}: ${resource}` : call.name);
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
