import type { AskPermission, GateDecision, PermissionOutcome, PermissionRequest, ToolCallInfo } from "../../src/core";
import { createGate, createMemoryRuleStore, type Rule, type RuleStore } from "../../src/permissions";

export const KNOWN = new Set(["bash", "read", "write", "edit", "forget", "note", "danger", "skill_manage"]);

export interface GateSetup {
  cwd?: string;
  mode?: "interactive" | "unattended";
  ask?: AskPermission;
  rules?: Rule[];
  allow?: string[];
  allowAll?: boolean;
  store?: RuleStore;
  irreversible?: string[];
  defaultAllow?: string[];
  platform?: NodeJS.Platform;
}

export const CWD = "/work/proj";

export function makeGate(s: GateSetup = {}) {
  const store = s.store ?? createMemoryRuleStore();
  const gate = createGate({
    cwd: s.cwd ?? CWD,
    mode: s.mode ?? "unattended",
    ...(s.ask ? { ask: s.ask } : {}),
    rules: s.rules ?? [],
    allow: s.allow ?? [],
    allowAll: s.allowAll ?? false,
    store,
    irreversibleTools: new Set(s.irreversible ?? ["forget", "danger"]),
    defaultAllowTools: new Set(s.defaultAllow ?? ["note"]),
    knownTools: KNOWN,
    platform: s.platform ?? "linux",
  });
  return { gate, store };
}

export function bash(command: string, id = "c1"): ToolCallInfo {
  return { id, name: "bash", args: { command }, describe: { action: "bash", resource: command, summary: `run ${command}` } };
}

export function fileCall(name: "read" | "write" | "edit", file: string, id = "c1"): ToolCallInfo {
  return { id, name, args: { path: file }, describe: { action: name, resource: file, summary: `${name} ${file}` } };
}

export function plain(name: string, id = "c1"): ToolCallInfo {
  return { id, name, args: {} };
}

export const signal = new AbortController().signal;

/** An ask function that records requests and answers with a fixed outcome. */
export function answering(outcome: PermissionOutcome | ((r: PermissionRequest) => PermissionOutcome)) {
  const requests: PermissionRequest[] = [];
  const ask: AskPermission = async (req) => {
    requests.push(req);
    return typeof outcome === "function" ? outcome(req) : outcome;
  };
  return { ask, requests };
}

export const select = (optionId: string): PermissionOutcome => ({ outcome: "selected", optionId });

/** Collapses a gate result so a table can say allow / deny / ask. An ask is observed through the ask callback. */
export async function verdictOf(
  s: GateSetup,
  call: ToolCallInfo,
): Promise<{ result: GateDecision; asked: PermissionRequest | undefined }> {
  const { ask, requests } = answering(select("reject_once"));
  const { gate } = makeGate({ ...s, mode: "interactive", ask });
  const result = await gate(call, signal);
  return { result, asked: requests[0] };
}

export function kindsOf(req: PermissionRequest | undefined): string[] {
  return (req?.options ?? []).map((o) => o.kind);
}
