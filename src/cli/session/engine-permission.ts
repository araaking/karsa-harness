// Karsa's answer when an external engine asks to run a tool: the emergency stop first, then Karsa's
// refusals that no answer lifts (a catastrophic command, `estop resume`), then the user. Claude's own
// settings decide what is asked at all; calls they approve never reach Karsa.

import { randomUUID } from "node:crypto";
import { estopPath } from "../../config";
import type { AskPermission, GateDecision, PermissionRequest, Tool, ToolCallInfo } from "../../core";
import { blockingFindings, bringsOutsideText, clearsEstop, hardDeny, reachesEstopState, type OutsideText } from "../../permissions";
import { isRecord } from "../../shared/is-record";
import { revealInvisible } from "../../shared/terminal-text";
import { errorMessage } from "../deps";
import { PERMISSION_TOOL_FULL } from "../engine/bridge-server";
import { redactValue } from "../engine/engine-redact";
import type { EnginePermissionCall, EnginePermissionHandler } from "../engine/engine-types";
import type { ExternalAgent } from "../engine/external-agent";
import { estopReasonFor, readEstopState } from "../store/estop-store";
import { describeClaudeTool } from "./engine-display";
import type { SessionOptions } from "./session-types";

/** Claude's tool names -> the names `karsa estop --tool` knows. */
const ALIASES: Readonly<Record<string, string>> = {
  Bash: "bash",
  PowerShell: "bash",
  Monitor: "bash",
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Glob: "glob",
  Grep: "grep",
  LS: "ls",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  Task: "subagent",
  Agent: "subagent",
  TodoWrite: "todo",
};

/** ACP tool kinds -> the Claude tool whose rules apply when the agent does not name its tool that way. */
const BY_KIND: Readonly<Record<string, string>> = {
  execute: "Bash",
  edit: "Edit",
  delete: "Write",
  move: "Write",
  read: "Read",
  search: "Grep",
  fetch: "WebFetch",
};

/** How long a permission request may be ahead of the stream that announces its call. */
const CALL_WAIT_MS = 10_000;
const MAX_DETAIL = 64 * 1024;

export interface EnginePermissionInputs {
  home: string;
  cwd: string;
  platform?: string | undefined;
  mode: "interactive" | "unattended";
  ask?: AskPermission | undefined;
  agent: () => ExternalAgent | undefined;
  /** Karsa's tools on its MCP server, by the name Claude sees. */
  karsaTools: ReadonlyMap<string, Tool>;
  /** Karsa's tools that need no question (memory tools that can be undone). */
  allowed: ReadonlySet<string>;
  /** Those of `allowed` that save: they ask once text from the web or an MCP server is in the session. */
  lasting: ReadonlySet<string>;
  outsideText: OutsideText;
  redact(text: string): string;
  observer?: SessionOptions["gateObserver"];
  onWarning(message: string): void;
}

function bashCommand(toolName: string, input: unknown): string | undefined {
  if (ALIASES[toolName] !== "bash") return undefined;
  const command = isRecord(input) ? input.command : undefined;
  if (Array.isArray(command)) return command.join(" ");
  return typeof command === "string" ? command : undefined;
}

/** What will run or change, when the summary does not show all of it. */
function detailOf(toolName: string, input: unknown): string {
  const args = isRecord(input) ? input : {};
  const command = bashCommand(toolName, input);
  if (command !== undefined) return command;
  if (ALIASES[toolName] === "bash") return "";
  const path = typeof args.file_path === "string" ? args.file_path : "";
  if (toolName === "Write" && typeof args.content === "string") return `${path}\n${args.content}`;
  if (toolName === "Edit" && typeof args.old_string === "string" && typeof args.new_string === "string") {
    return `${path}\n--- replace ---\n${args.old_string}\n+++ with +++\n${args.new_string}`;
  }
  return JSON.stringify(input, null, 2) ?? "";
}

/** `bringsOutsideText` for a call of the engine's own tools, or of an MCP server's. */
export function engineCallBringsOutsideText(toolName: string, args: unknown): boolean {
  return bringsOutsideText(ALIASES[toolName] ?? toolName, bashCommand(toolName, args));
}

export function createEnginePermission(i: EnginePermissionInputs): EnginePermissionHandler {
  const stateFile = estopPath(i.home);

  /** The Claude tool name whose rules apply to this call. */
  function policyName({ toolName, kind }: EnginePermissionCall): string {
    if (Object.hasOwn(ALIASES, toolName) || i.karsaTools.has(toolName) || toolName.startsWith("mcp__")) return toolName;
    return (kind !== undefined ? BY_KIND[kind] : undefined) ?? toolName;
  }

  function stopReason(call: EnginePermissionCall): string | undefined {
    const name = policyName(call);
    const karsa = i.karsaTools.get(call.toolName)?.name;
    const alias = ALIASES[name] ?? karsa ?? call.toolName;
    const reason = estopReasonFor(i.home, call.toolName) ?? estopReasonFor(i.home, alias);
    if (reason !== undefined) return reason;
    // An agent that does not hand over the command usually puts it in the call's title.
    const command = bashCommand(name, call.input) ?? (ALIASES[name] === "bash" ? (call.summary ?? "") : undefined);
    if (command !== undefined) {
      // Refused whatever the state: the same rules as Karsa's own bash tool.
      if (clearsEstop(command)) return "only the user may lift an emergency stop, with `karsa estop resume` in their own terminal";
      const hit = hardDeny(command);
      if (hit) return `this command is blocked as catastrophic (${hit})`;
      const blocked = blockingFindings(command);
      if (blocked.length > 0) return `blocked by the shell scan (${blocked.map((f) => f.detail).join("; ")})`;
    }
    const state = readEstopState(i.home);
    if (!state.network && state.tools.length === 0) return undefined;
    const description = describeClaudeTool(name, command !== undefined ? { command } : call.input);
    const writes = alias === "edit" || alias === "write";
    const target: ToolCallInfo = {
      id: call.toolCallId,
      name: alias,
      args: call.input,
      describe: description,
      ...(writes && call.paths?.length ? { resources: call.paths.map((p) => ({ action: "write", resource: p, summary: p })) } : {}),
    };
    const where = { cwd: i.cwd, home: i.home, stateFile, platform: (i.platform ?? process.platform) as NodeJS.Platform };
    return reachesEstopState(target, where)
      ? "Emergency stop is active, and only you may lift it: run `karsa estop resume` in your own terminal."
      : undefined;
  }

  function request(call: EnginePermissionCall): PermissionRequest {
    const summary = i.redact(call.summary ?? describeClaudeTool(call.toolName, call.input).summary);
    const full = i.redact(call.summary !== undefined ? (call.detail ?? call.summary) : detailOf(call.toolName, call.input));
    const detail = full.length > MAX_DETAIL ? `${full.slice(0, MAX_DETAIL)}\n[... ${full.length - MAX_DETAIL} more characters]` : full;
    const options = call.options ?? [
      { id: "allow_once", name: "Allow once", kind: "allow_once" as const },
      { id: "reject_once", name: "Reject", kind: "reject_once" as const },
    ];
    return {
      id: randomUUID(),
      toolCallId: call.toolCallId,
      tool: call.toolName,
      summary: revealInvisible(summary),
      ...(detail !== summary ? { detail: revealInvisible(detail) } : {}),
      options,
    };
  }

  async function decide(call: EnginePermissionCall, signal: AbortSignal): Promise<GateDecision & { optionId?: string }> {
    const stopped = stopReason(call);
    if (stopped !== undefined) {
      // Everything is stopped: the whole turn ends, not only this call.
      if (readEstopState(i.home).all) i.agent()?.abort();
      return { decision: "deny", source: "rule", reason: stopped };
    }
    const held = i.outsideText.seen && i.lasting.has(call.toolName);
    if (i.allowed.has(call.toolName) && !held) return { decision: "allow", source: "rule" };
    if (call.toolName === "AskUserQuestion") {
      return { decision: "deny", source: "rule", reason: "Karsa cannot show this question; ask it in your reply instead" };
    }
    if (i.mode !== "interactive" || !i.ask) {
      const why = held ? ": it saves lasting memory, and text from the web or an MCP server is in this session" : "";
      return { decision: "deny", source: "unattended", reason: `needs approval, and nobody is present to give it${why}` };
    }
    const asked = request(call);
    const outcome = await i.ask(asked, signal);
    const chosen = outcome.outcome === "selected" ? asked.options.find((o) => o.id === outcome.optionId) : undefined;
    if (!chosen || signal.aborted) return { decision: "deny", source: "user", reason: "the request was cancelled" };
    if (chosen.kind === "reject_once") {
      const feedback = outcome.outcome === "selected" ? outcome.feedback?.trim().slice(0, 2000) : undefined;
      const reason = feedback ? `the user rejected this call: ${feedback}` : "the user rejected this call";
      return { decision: "deny", source: "user", reason, optionId: chosen.id };
    }
    // Asked again: a stop may have been engaged while the question was open.
    const late = stopReason(call);
    if (late !== undefined) return { decision: "deny", source: "rule", reason: late };
    return { decision: "allow", source: "user", optionId: chosen.id };
  }

  return async (call, signal) => {
    let decision: GateDecision & { optionId?: string };
    try {
      decision = await decide(call, signal);
    } catch (e) {
      decision = { decision: "deny", source: "default", reason: `the permission check failed (${errorMessage(e)})` };
    }
    const { optionId, ...gate } = decision;
    const reason = gate.reason === undefined ? undefined : i.redact(gate.reason);
    await i.agent()?.logPermission({
      toolCallId: call.toolCallId,
      name: call.toolName,
      decision: gate.decision,
      source: gate.source,
      ...(reason !== undefined ? { reason } : {}),
    });
    if (i.observer) {
      try {
        const args = redactValue(i.redact, call.input);
        const info = { id: call.toolCallId, name: call.toolName, args, describe: describeClaudeTool(call.toolName, args) };
        await i.observer(info, { ...gate, ...(reason !== undefined ? { reason } : {}) });
      } catch (e) {
        i.onWarning(`permission observer failed: ${errorMessage(e)}`);
      }
    }
    const option = optionId !== undefined ? { optionId } : {};
    if (gate.decision === "allow") return { allow: true, ...option };
    return { allow: false, message: `Permission denied: ${reason ?? "no reason given"}`, ...option };
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The claude-cli permission prompt tool. It answers only real prompts: a call Claude announced in the
 * running turn. A call of the tool itself by the model (its settings may allow it) is refused.
 */
export function claudePermissionPrompt(agent: () => ExternalAgent | undefined, handler: EnginePermissionHandler) {
  const deny = (message: string) => ({ behavior: "deny", message });
  return async (args: Record<string, unknown>, signal: AbortSignal): Promise<object> => {
    const toolName = typeof args.tool_name === "string" ? args.tool_name : "";
    const id = typeof args.tool_use_id === "string" ? args.tool_use_id : "";
    if (toolName === "" || toolName === PERMISSION_TOOL_FULL) return deny("This is not a permission request Karsa answers.");
    const running = agent();
    if (!running?.running) return deny("No turn is running, so nobody can be asked.");
    const until = Date.now() + CALL_WAIT_MS;
    for (;;) {
      const calls = running.openCalls();
      if (calls.some((c) => c.name === PERMISSION_TOOL_FULL)) return deny("This tool is only for the CLI's own permission prompts.");
      const call = calls.find((c) => c.name === toolName && (id === "" || c.id === id));
      if (call) {
        const answer = await handler({ toolCallId: call.id, toolName, input: args.input ?? call.args }, signal);
        return answer.allow ? { behavior: "allow", updatedInput: {} } : deny(answer.message);
      }
      if (signal.aborted || !running.running || Date.now() > until) return deny("Karsa saw no such tool call in this turn.");
      await sleep(20);
    }
  };
}
