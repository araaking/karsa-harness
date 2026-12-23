// Builds what a session needs to talk back to the client: permission and other questions, plan
// updates, and the client's file system and terminal.

import { asRecord, clientFsFor, clientTerminalFor, type ClientLink } from "./client-adapters";
import type { Slot } from "./entry";
import type { McpServerSpec } from "./params";
import { createAsk } from "./permission";
import type { OpenParams, PlanEntryUpdate } from "./types";
import type { PlanEntry } from "./updates";

export function openParams(
  link: ClientLink,
  cwd: string,
  mcpServers: McpServerSpec[],
  slot: Slot,
  extra?: { additionalDirectories?: string[]; systemPrompt?: string },
): OpenParams {
  const { conn, capabilities } = link;
  return {
    cwd,
    mcpServers,
    ...(extra?.additionalDirectories !== undefined ? { additionalDirectories: extra.additionalDirectories } : {}),
    ...(extra?.systemPrompt !== undefined ? { systemPrompt: extra.systemPrompt } : {}),
    clientFs: clientFsFor(link, slot),
    clientTerminal: clientTerminalFor(link, slot),
    onWarning(message: string) {
      if (slot.warn) slot.warn(message);
      else (slot.warnings ??= []).push(message);
    },
    async onPlan(entries: PlanEntryUpdate[], planId?: string) {
      const plan: PlanEntry[] = entries.map((e) => ({
        content: e.content,
        status: e.status,
        ...(e.priority !== undefined ? { priority: e.priority } : {}),
      }));
      await slot.translator?.planUpdate(plan, planId);
    },
    ask: createAsk({
      conn: { request: (m, p, o) => conn.request(m, p, o) },
      sessionId: () => slot.id ?? "",
      snapshot: (req) =>
        slot.translator?.snapshot(req.toolCallId, req.summary) ?? {
          toolCallId: req.toolCallId,
          title: req.summary,
          kind: "other",
        },
    }),
    askUser: async (req, signal) => {
      const opts = req.options ?? [];
      // v1: each mode is advertised on its own, so `{}` or `{ url: {} }` allows no form.
      const hasElicitation =
        capabilities()?.elicitation === true || asRecord(asRecord(capabilities()?.elicitation)?.form) !== undefined;
      if (hasElicitation) {
        const requestedSchema =
          opts.length > 0
            ? {
                type: "object",
                properties: {
                  choice: {
                    type: "string",
                    enum: opts.map((o) => o.id),
                  },
                  ...(req.allowFreeText !== false ? { text: { type: "string" } } : {}),
                },
              }
            : {
                type: "object",
                properties: { text: { type: "string" } },
              };
        try {
          const raw = asRecord(
            await conn.request(
              "elicitation/create",
              { sessionId: slot.id ?? "", mode: "form", message: req.question, requestedSchema },
              { signal },
            ),
          );
          if (raw?.action !== "accept") return { kind: "cancelled" };
          const content = asRecord(raw.content);
          if (typeof content?.choice === "string" && content.choice !== "") {
            return { kind: "option", id: content.choice };
          }
          if (typeof content?.text === "string" && content.text.trim() !== "") {
            return { kind: "text", text: content.text.trim() };
          }
          return { kind: "cancelled" };
        } catch {
          return { kind: "cancelled" };
        }
      }
      // Fallback when client does not advertise elicitation: request_permission with the question options.
      const fallbackOptions =
        opts.length > 0
          ? [
              ...opts.map((o) => ({ optionId: o.id, name: o.label, kind: "allow_once" })),
              { optionId: "__cancel__", name: "Cancel", kind: "reject_once" },
            ]
          : [
              { optionId: "__yes__", name: "Yes", kind: "allow_once" },
              { optionId: "__cancel__", name: "Cancel", kind: "reject_once" },
            ];
      try {
        const res = asRecord(
          await conn.request(
            "session/request_permission",
            {
              sessionId: slot.id ?? "",
              toolCall: { toolCallId: `ask_${Date.now()}`, title: req.question, kind: "other" },
              options: fallbackOptions,
            },
            { signal },
          ),
        );
        const outcome = asRecord(res?.outcome);
        const selected = outcome?.outcome === "selected" && typeof outcome.optionId === "string" ? outcome.optionId : undefined;
        if (!selected || selected === "__cancel__") return { kind: "cancelled" };
        if (selected === "__yes__") return { kind: "text", text: "yes" };
        return { kind: "option", id: selected };
      } catch {
        return { kind: "cancelled" };
      }
    },
    async onGateDecision(call, decision) {
      if (decision.decision === "allow") await slot.translator?.executionApproved(call.id);
    },
  };
}
