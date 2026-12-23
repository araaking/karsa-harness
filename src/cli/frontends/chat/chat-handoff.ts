// `/handoff [focus]`: a brief of this session, and a new session that starts with it.

import { randomUUID } from "node:crypto";
import { sessionLogPath } from "../../../config";
import { compactionText, estimateMessagesChars } from "../../../core";
import { costOf } from "../../../llm";
import { stripTerminalControls } from "../../../shared/terminal-text";
import { makeTitle, saveStoredTitle } from "../../store/session-list";
import type { ChatScope } from "./chat-scope";
import { errorMessage } from "../../deps";
import { writeHandoffBrief } from "../../session/session-compaction";
import { createSeededSession, readStoredSession } from "../../store/session-store";
import { registerUnavailable } from "../../session/session-commands";

export function registerHandoffCommand(scope: ChatScope): void {
  const { ui, loaded, host } = scope;
  const { session } = host;
  if (!session.native) return registerUnavailable(host.commands, session.engine.label, ["handoff"]);
  const stay = (why: string) => ({ handled: true, output: `No handoff: ${why}. You are still in session ${session.sessionId}.` });
  host.commands.register(
    "handoff",
    async (args) => {
      const focus = args.trim();
      const messages = session.agent.messages;
      if (!messages.some((m) => m.role === "assistant")) return stay("there is no conversation to hand off yet");
      const overCap = await session.overSpendCap();
      if (overCap !== undefined) return stay(overCap.replace(/\.$/, ""));
      // Ctrl+C now cancels the summary, not the chat.
      const cancel = new AbortController();
      const onInterrupt = ui.onInterrupt;
      ui.onInterrupt = (signal) => {
        cancel.abort();
        if (signal === "SIGTERM" || signal === "SIGHUP") onInterrupt(signal);
      };
      try {
        ui.out(ui.s.dim("Writing the brief… (Ctrl+C cancels)"));
        const brief = await writeHandoffBrief({
          config: loaded.config,
          deps: ui.deps,
          messages,
          model: session.agent.model,
          on: session.providers?.current().primary === false ? session.providers.active() : undefined,
          focus,
          signal: AbortSignal.any([cancel.signal, ui.stop.signal]),
          onWarning: (m) => ui.warn(m),
        });
        if ("refused" in brief) return stay(brief.refused);
        const parent = await readStoredSession(session.dir, sessionLogPath(session.dir));
        const text = compactionText(brief.summary);
        const usage = brief.usage;
        const briefModel = brief.model ?? session.agent.model;
        // `session.costOf` prices the session's model; a pinned summarizer model is priced by name.
        const cost =
          usage === undefined
            ? undefined
            : briefModel === session.agent.model
              ? session.costOf(usage)
              : costOf(briefModel, usage, loaded.config.pricing);
        if (usage) await session.recordSpend(briefModel, usage, cost);
        const next = await createSeededSession(loaded.home, parent, {
          newId: ui.deps.newSessionId?.() ?? randomUUID().slice(0, 8),
          nowMs: ui.deps.now(),
          model: session.agent.model,
          modelSwitch: session.modelChoice?.(),
          text,
          ...(usage
            ? {
                spent: { usage, cost, droppedMessages: messages.length },
              }
            : {}),
        });
        const title = makeTitle(`Handoff from ${session.sessionId}${focus ? `: ${focus}` : ""}`);
        if (title) await saveStoredTitle(next.dir, title).catch((e) => ui.warn(`could not save the title: ${errorMessage(e)}`));
        scope.switchTo = next;
        const tokens = Math.round(estimateMessagesChars([{ role: "user", content: [{ type: "text", text }] }]) / 4);
        return {
          handled: true,
          exit: true,
          output:
            `Brief: ${brief.summary.length.toLocaleString("en-US")} characters (~${tokens.toLocaleString("en-US")} tokens). ` +
            `Continuing in session ${next.replay.header.id}; ${session.sessionId} is unchanged (/resume ${session.sessionId}).`,
        };
      } catch (e) {
        return stay(stripTerminalControls(errorMessage(e)));
      } finally {
        ui.onInterrupt = onInterrupt;
      }
    },
    { description: "Continue in a new session from a brief of this one", argumentHint: "[focus]", builtin: true },
  );
}
