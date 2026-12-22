// Karsa's permission question <-> `session/request_permission`.

import type { AskPermission, PermissionOutcome, PermissionRequest } from "../core";
import { revealInvisible, stripTerminalControlsMultiline } from "../shared/terminal-text";
import type { Connection } from "./jsonrpc";
import { toolContent, type ToolCallSnapshot } from "./updates";

const CANCELLED: PermissionOutcome = { outcome: "cancelled" };

/**
 * Params of the request: the call the client already knows (its `rawInput` was sent with it), the
 * full text of what will run when the title does not show all of it, and Karsa's options as they are.
 */
export function permissionParams(sessionId: string, req: PermissionRequest, call: ToolCallSnapshot): Record<string, unknown> {
  return {
    sessionId,
    toolCall: {
      toolCallId: call.toolCallId,
      // The client's title comes from the tool, not from the gate's request.
      title: revealInvisible(call.title),
      kind: call.kind,
      ...(req.detail !== undefined && req.detail !== ""
        ? { content: toolContent(stripTerminalControlsMultiline(req.detail)) }
        : {}),
      ...(call.locations ? { locations: call.locations } : {}),
    },
    options: req.options.map((o) => ({ optionId: o.id, name: o.name, kind: o.kind })),
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The client's answer as a Karsa outcome. Only `selected` with the id of one of OUR options counts;
 * `cancelled`, an unknown option id and any other shape are `cancelled`, never an approval.
 */
export function parsePermissionResponse(result: unknown, req: PermissionRequest): PermissionOutcome {
  if (!isObject(result) || !isObject(result.outcome)) return CANCELLED;
  const outcome = result.outcome;
  if (outcome.outcome !== "selected") return CANCELLED;
  const optionId = outcome.optionId;
  if (typeof optionId !== "string" || !req.options.some((o) => o.id === optionId)) return CANCELLED;
  return { outcome: "selected", optionId };
}

export interface AskOptions {
  conn: Pick<Connection, "request">;
  /** Read when the question is asked (the id of a new session is only known after it is created). */
  sessionId(): string;
  snapshot(req: PermissionRequest): ToolCallSnapshot;
}

/** The `AskPermission` a session's gate uses. Never throws: any failure of the request is a cancel. */
export function createAsk(options: AskOptions): AskPermission {
  return async (req, signal) => {
    if (signal.aborted) return CANCELLED;
    try {
      const result = await options.conn.request(
        "session/request_permission",
        permissionParams(options.sessionId(), req, options.snapshot(req)),
        { signal },
      );
      return parsePermissionResponse(result, req);
    } catch {
      // An error response, a closed connection or our own abort.
      return CANCELLED;
    }
  };
}
