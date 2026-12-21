// Running one prompt of a session, and the title that comes out of the first one.

import type { Content, PromptResult } from "../core";
import { errorMessage } from "../shared/errors";
import { partsToText } from "./content";
import { cancel, type Entry } from "./entry";
import { ErrorCode, RpcError, type Connection, type RequestContext } from "./jsonrpc";

export async function emitTitleUpdate(conn: Connection, entry: Entry, title: string): Promise<void> {
  entry.hasTitle = true;
  await entry.session.setTitle?.(title);
  await conn.notify("session/update", {
    sessionId: entry.id,
    update: { sessionUpdate: "session_info_update", title, updatedAt: new Date().toISOString() },
  });
}

/** `session/prompt` on a session that is free: marks it running, expands a slash command, drives the agent. */
export async function runPrompt(
  deps: { conn: Connection; redact(text: string): string },
  entry: Entry,
  parts: Content[],
  ctx: RequestContext,
): Promise<unknown> {
  const { conn } = deps;
  const rawText = partsToText(parts).trim();
  entry.running = true;
  entry.cancelled = false;
  let release!: () => void;
  entry.settled = new Promise<void>((r) => (release = r));
  const onCancelRequest = (): void => cancel(entry);
  ctx.signal.addEventListener("abort", onCancelRequest, { once: true });
  try {
    if (rawText.startsWith("/")) {
      const command = await entry.session.dispatchLine?.(rawText);
      // The agent was idle while the command expanded, so its abort did nothing.
      if (entry.cancelled) return { stopReason: "cancelled" };
      if (command?.kind === "prompt") {
        parts = [{ type: "text", text: command.text }];
      } else if (command !== undefined && command.kind !== "unknown") {
        if (command.output) {
          await conn.notify("session/update", {
            sessionId: entry.id,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: command.output } },
          });
        }
        return { stopReason: "end_turn" };
      }
    }
    let result: PromptResult;
    try {
      result =
        entry.session.agent.promptContent !== undefined
          ? await entry.session.agent.promptContent(parts)
          : await entry.session.agent.prompt(partsToText(parts));
    } catch (err) {
      if (entry.cancelled) result = { stopReason: "cancelled" };
      else throw new RpcError(ErrorCode.InternalError, deps.redact(errorMessage(err)));
    }
    await entry.translator.finish();
    if (result.stopReason === "error") {
      // A failure caused by the abort is a cancellation, not an error.
      if (entry.cancelled) return { stopReason: "cancelled" };
      throw new RpcError(ErrorCode.InternalError, deps.redact(result.error ?? "The model call failed."));
    }
    if (!entry.hasTitle && result.stopReason !== "cancelled" && rawText !== "") {
      const flat = rawText.replace(/\s+/g, " ").trim();
      const candidate = flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
      if (candidate !== "") await emitTitleUpdate(conn, entry, candidate);
    }
    return { stopReason: result.stopReason };
  } finally {
    ctx.signal.removeEventListener("abort", onCancelRequest);
    entry.running = false;
    release();
  }
}
