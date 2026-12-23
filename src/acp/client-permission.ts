// An external agent's `session/request_permission` <-> Karsa's permission question. Nothing but the
// pick of an offered option is ever an approval; every failure answers `cancelled`.

import type { PermissionOutcome, PermissionRequest } from "../core";
import { errorMessage } from "../shared/errors";
import { isRecord } from "../shared/is-record";
import { revealInvisible, stripTerminalControlsMultiline } from "../shared/terminal-text";
import { mergeToolCall, readContent } from "./client-updates";
import type { AcpPermissionDecision, AcpToolCall } from "./types";

/** What the question is about, for a caller that decides more than the request shows. */
export interface AcpAskContext {
  /** Everything known about the call. */
  call: AcpToolCall;
  /** The id of the agent's one-time rejection, if it offers one: the answer to a refusal by rule. */
  rejectOnce?: string;
}

export interface AcpPermissionHooks {
  /** Shows the question (core's `AskPermission` fits); questions come one at a time. */
  ask(request: PermissionRequest, signal: AbortSignal, context: AcpAskContext): Promise<PermissionOutcome>;
  /** The emergency stop: a returned reason denies the call without asking. A throw denies too. */
  estop?(call: AcpToolCall): string | undefined;
  onDecision?(decision: AcpPermissionDecision): void;
  /** The note typed with a rejection. ACP has no field for it, so the agent never gets it from here. */
  onFeedback?(feedback: string, call: AcpToolCall): void;
}

export type AcpPermissionResponse =
  | { outcome: { outcome: "cancelled" } }
  | { outcome: { outcome: "selected"; optionId: string } };

export type PermissionResponder = (
  params: unknown,
  /** Aborts when the turn is cancelled, the agent withdraws the request or the connection ends. */
  signal: AbortSignal,
  known: (toolCallId: string) => AcpToolCall | undefined,
) => Promise<AcpPermissionResponse>;

const CANCELLED: PermissionOutcome = { outcome: "cancelled" };
const RESPONSE_CANCELLED: AcpPermissionResponse = { outcome: { outcome: "cancelled" } };
const selected = (optionId: string): AcpPermissionResponse => ({ outcome: { outcome: "selected", optionId } });

/** The kinds offered, in the order shown: a front end's "no" takes the first rejection, the one-time one. */
const KINDS = ["allow_once", "allow_always", "reject_once", "reject_always"] as const;
type Kind = (typeof KINDS)[number];

interface Offered {
  id: string;
  name: string;
  kind: Kind;
}

const clean = (text: string): string => revealInvisible(stripTerminalControlsMultiline(text));
const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();

function offeredOptions(value: unknown): Offered[] {
  const out = (Array.isArray(value) ? value : []).flatMap((o): Offered[] => {
    if (!isRecord(o) || typeof o.optionId !== "string" || !(KINDS as readonly unknown[]).includes(o.kind)) return [];
    return [{ id: o.optionId, name: typeof o.name === "string" ? o.name : o.optionId, kind: o.kind as Kind }];
  });
  return out.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
}

const marked = (text: string, mark: string): string => text.split("\n").map((l) => `${mark} ${l}`).join("\n");

/** Everything that will run or change. Input that is not shown verbatim otherwise is listed in full. */
function detailOf(call: AcpToolCall, content: unknown, summary: string): string | undefined {
  const parts: string[] = [];
  const shown = new Set<string>();
  const show = (value: string, text = value): void => {
    if (shown.has(value)) return;
    shown.add(value);
    parts.push(text);
  };
  if (call.title.includes("\n")) show(call.title);
  const input = call.rawInput;
  if (isRecord(input) && typeof input.command === "string") show(input.command);
  for (const d of call.diffs ?? []) {
    parts.push([d.path, ...(d.oldText !== undefined ? [marked(d.oldText, "-")] : []), marked(d.newText, "+")].join("\n"));
    for (const value of [d.path, d.oldText, d.newText]) if (value !== undefined) shown.add(value);
  }
  const text = readContent(content).text;
  if (text !== "") show(text);
  const isShown = (v: unknown): boolean => typeof v === "string" && shown.has(v);
  if (isRecord(input)) {
    const rest = Object.entries(input).filter(([, v]) => !isShown(v));
    if (rest.length > 0) parts.push(JSON.stringify(Object.fromEntries(rest), null, 2));
  } else if (input !== undefined) {
    if (!isShown(input)) parts.push(typeof input === "string" ? input : JSON.stringify(input, null, 2));
  } else {
    for (const { path } of call.locations ?? []) show(path);
  }
  const detail = clean(parts.join("\n\n"));
  return detail === "" || detail === summary ? undefined : detail;
}

/** `task`, or `cancelled` as soon as `signal` aborts or the task fails. */
function unlessAborted(task: Promise<PermissionOutcome>, signal: AbortSignal): Promise<PermissionOutcome> {
  return new Promise((resolve) => {
    const onAbort = (): void => resolve(CANCELLED);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void task
      .then(resolve, () => resolve(CANCELLED))
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createPermissionResponder(hooks: AcpPermissionHooks): PermissionResponder {
  let queue: Promise<unknown> = Promise.resolve();

  return async (params, signal, known) => {
    if (!isRecord(params) || !isRecord(params.toolCall)) return RESPONSE_CANCELLED;
    const sent = params.toolCall;
    if (typeof sent.toolCallId !== "string") return RESPONSE_CANCELLED;
    const options = offeredOptions(params.options);
    if (options.length === 0 || signal.aborted) return RESPONSE_CANCELLED;
    const call = mergeToolCall(sent.toolCallId, sent, known(sent.toolCallId));
    const decide = (decision: "allow" | "deny", source: "rule" | "user", reason?: string): void =>
      hooks.onDecision?.({
        toolCallId: call.toolCallId,
        name: call.name,
        decision,
        source,
        ...(reason !== undefined ? { reason } : {}),
      });
    const cancel = (): AcpPermissionResponse => {
      decide("deny", "user", "the request was cancelled");
      return RESPONSE_CANCELLED;
    };
    const stopReason = (): string | undefined => {
      try {
        return hooks.estop?.(call);
      } catch (err) {
        return `The emergency stop could not be checked: ${errorMessage(err)}`;
      }
    };
    const deny = (reason: string): AcpPermissionResponse => {
      decide("deny", "rule", reason);
      // Never `reject_always`: the agent would remember a stop that is meant to be lifted.
      const reject = options.find((o) => o.kind === "reject_once");
      return reject ? selected(reject.id) : RESPONSE_CANCELLED;
    };

    const stopped = stopReason();
    // The check itself may cancel the turn (a stop of everything does).
    if (signal.aborted) return cancel();
    if (stopped !== undefined) return deny(stopped);

    const summary = oneLine(call.title || call.name);
    const detail = detailOf(call, sent.content, summary);
    const request: PermissionRequest = {
      id: crypto.randomUUID(),
      toolCallId: call.toolCallId,
      tool: oneLine(call.name),
      summary,
      ...(detail !== undefined ? { detail } : {}),
      options: options.map((o) => ({ id: o.id, name: oneLine(o.name), kind: o.kind === "reject_always" ? "reject_once" : o.kind })),
    };
    const once = options.find((o) => o.kind === "reject_once");
    const context: AcpAskContext = { call, ...(once ? { rejectOnce: once.id } : {}) };
    const task = queue.then(() => (signal.aborted ? CANCELLED : hooks.ask(request, signal, context)));
    queue = unlessAborted(task, signal);
    const outcome = await unlessAborted(task, signal);
    if (signal.aborted || outcome.outcome !== "selected") return cancel();
    const chosen = options.find((o) => o.id === outcome.optionId);
    if (!chosen) return cancel();
    if (chosen.kind.startsWith("reject")) {
      const feedback = outcome.feedback?.trim();
      if (feedback) hooks.onFeedback?.(feedback, call);
      decide("deny", "user", `the user rejected this call${feedback ? `: ${feedback}` : ""}`);
      return selected(chosen.id);
    }
    // A stop raised while the question was open wins over the approval.
    const late = stopReason();
    if (signal.aborted) return cancel();
    if (late !== undefined) return deny(late);
    decide("allow", "user");
    return selected(chosen.id);
  };
}
