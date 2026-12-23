// The chat's side of permission requests and `ask_user` questions.

import type { AskPermission, AskUser } from "../../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import { createTerminalAsk } from "../../ui/ask";
import type { ChatUi } from "./chat-ui";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";

export function createChatAsk(ui: ChatUi): { ask: AskPermission; askUser: AskUser } {
  const { deps } = ui;
  const rawAsk = createTerminalAsk({ reader: ui.reader, out: deps.stdout, breakLine: () => ui.breakLine(), color: ui.color });
  const ask: AskPermission = async (req, signal) => {
    ui.steerPause?.();
    try {
      if (ui.rawTty && !signal.aborted) {
        ui.breakLine();
        ui.releaseReader();
        const items = req.options.map((o) => ({ value: o.id, label: o.name }));
        try {
          const picked = await interactiveSelect(
            deps.stdin,
            deps.stdout,
            `Permission needed (${req.tool})`,
            req.options.some((o) => o.kind === "reject_once")
              ? [...items, { value: "__reject_note__", label: "Reject with a note…" }]
              : items,
            0,
            ui.color,
            {
              subtitle: "Choose action",
              detail: req.detail ?? req.summary,
              footer: "enter select · esc cancel",
              framed: true,
              accent: "amber",
              showDefaultTag: false,
              confirm: "enter",
              signal: AbortSignal.any([signal, ui.stop.signal]),
            },
          );
          if (picked === "__reject_note__") {
            const rejectOpt = req.options.find((o) => o.kind === "reject_once");
            if (!rejectOpt) return { outcome: "cancelled" };
            const noteSignal = AbortSignal.any([signal, ui.stop.signal]);
            const typed = await ui.reader.readLine(
              ui.pretty ? `${ui.s.yellow("✕")} Reject note: ` : "Reject note (empty for plain reject): ",
              noteSignal,
            );
            if (typed === undefined || noteSignal.aborted) return { outcome: "cancelled" };
            const feedback = typed.trim();
            return feedback !== ""
              ? { outcome: "selected", optionId: rejectOpt.id, feedback }
              : { outcome: "selected", optionId: rejectOpt.id };
          }
          return { outcome: "selected", optionId: picked };
        } catch (e) {
          if (e instanceof PromptCancelledError) {
            if (e.reason !== "aborted") ui.onInterrupt();
            return { outcome: "cancelled" };
          }
          throw e;
        }
      }
      return await rawAsk(req, signal);
    } finally {
      ui.steerResume?.();
    }
  };
  const askUser: AskUser = async (req, signal) => {
    ui.steerPause?.();
    try {
      ui.breakLine();
      const options = req.options ?? [];
      const allowFree = req.allowFreeText !== false;
      if (ui.rawTty && !signal.aborted && options.length > 0) {
        ui.releaseReader();
        const items = options.map((o) => ({ value: `opt:${o.id}`, label: o.label }));
        if (allowFree) items.push({ value: "__custom__", label: "Type a custom answer…" });
        try {
          const picked = await interactiveSelect(deps.stdin, deps.stdout, req.question, items, 0, ui.color, {
            footer: "enter select · esc cancel",
            framed: true,
            showDefaultTag: false,
            confirm: "enter",
            signal: AbortSignal.any([signal, ui.stop.signal]),
          });
          if (picked !== "__custom__") return { kind: "option", id: picked.slice("opt:".length) };
        } catch (e) {
          if (e instanceof PromptCancelledError) return { kind: "cancelled" };
          throw e;
        }
        const typed = await ui.reader.readLine(ui.pretty ? `${ui.s.cyan("❯")} Answer: ` : "Answer (empty to cancel): ", signal);
        if (typed === undefined || signal.aborted) return { kind: "cancelled" };
        const t = typed.trim();
        return t === "" ? { kind: "cancelled" } : { kind: "text", text: t };
      }
      const question = stripTerminalControlsMultiline(req.question);
      ui.out(ui.pretty ? `${ui.s.cyan("?")} ${ui.s.bold(question)}` : `Question: ${question}`);
      options.forEach((o, i) => {
        const label = stripTerminalControls(o.label);
        ui.out(ui.pretty ? `  ${ui.s.cyan(`${i + 1})`)} ${label}` : `  ${i + 1}) ${label}`);
      });
      const hint =
        options.length > 0
          ? `Answer (1-${options.length}${allowFree ? " or text" : ""}, empty to cancel): `
          : "Answer (empty to cancel): ";
      const line = await ui.reader.readLine(hint, signal);
      if (line === undefined || signal.aborted) return { kind: "cancelled" };
      const t = line.trim();
      if (t === "") return { kind: "cancelled" };
      if (/^\d+$/.test(t)) {
        const idx = Number(t) - 1;
        if (options[idx]) return { kind: "option", id: options[idx]!.id };
      }
      const byId = options.find((o) => o.id.toLowerCase() === t.toLowerCase());
      if (byId) return { kind: "option", id: byId.id };
      if (!allowFree) return { kind: "cancelled" };
      return { kind: "text", text: t };
    } finally {
      ui.steerResume?.();
    }
  };
  return { ask, askUser };
}
