// The chat's own slash commands that act on the running session.

import { PERMISSION_MODES, sessionOutputsDir, type PermissionMode } from "../../../config";
import { CHAT_COMMAND_NAMES, CHAT_COMMANDS_HELP } from "./chat-help";
import { PERMISSION_MODE_DESC } from "./chat-slash";
import type { ChatScope } from "./chat-scope";
import { readClipboardImageAsync } from "../../ui/clipboard";
import { formatRegistryHelp } from "../../session/commands";
import { errorMessage } from "../../deps";
import { imageByteLimitForConfig } from "../../session/llm";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import { noArgs, registerUnavailable } from "../../session/session-commands";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";

export function registerChatBuiltins(scope: ChatScope): void {
  const { ui, loaded, host } = scope;
  const { session } = host;
  const { agent } = session;
  host.commands.register("exit", noArgs("exit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
  host.commands.register("quit", noArgs("quit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
  host.commands.register(
    "help",
    noArgs("help", () => {
      if (!session.native) {
        const examples = session.setEngineModel ? "/compact and /context" : "/compact, /context and /model";
        const note = `Other /commands go to ${session.engine.label} as typed, for example ${examples}.`;
        return { handled: true, output: stripTerminalControlsMultiline(`Commands:\n${formatRegistryHelp(host.commands.list())}\n${note}`) };
      }
      const extra = host.commands.list().filter((c) => !CHAT_COMMAND_NAMES.has(c.name));
      if (!ui.pretty) {
        // Names and descriptions of custom commands come from files.
        const customBlock = extra.length > 0 ? `\nCustom commands:\n${stripTerminalControlsMultiline(formatRegistryHelp(extra))}` : "";
        return { handled: true, output: `${CHAT_COMMANDS_HELP}${customBlock}` };
      }
      const builtins = host.commands.list().filter((c) => CHAT_COMMAND_NAMES.has(c.name));
      const allRows = [...builtins, ...extra];
      const labelW = Math.min(36, Math.max(...allRows.map((c) => c.name.length + 1 + (c.argumentHint ? c.argumentHint.length + 1 : 0)), 12));
      const fmtRow = (c: { name: string; description: string; argumentHint?: string }) => {
        const lbl = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`;
        const pad = " ".repeat(Math.max(2, labelW - lbl.length + 2));
        return `  ${ui.s.cyan(stripTerminalControls(lbl))}${pad}${ui.s.dim(stripTerminalControls(c.description))}`;
      };
      const lines: string[] = [ui.s.bold("Commands"), ...builtins.map(fmtRow)];
      if (extra.length > 0) lines.push("", ui.s.bold("Custom commands"), ...extra.map(fmtRow));
      lines.push(
        "",
        ui.s.dim("Shortcuts: Shift+Tab cycle permission mode · Alt+Enter new line · Ctrl+V paste image · Ctrl+C stop turn / exit"),
      );
      return { handled: true, output: lines.join("\n") };
    }),
    { description: "Show this help", builtin: true, midTurn: true },
  );
  host.commands.register(
    "dequeue",
    noArgs("dequeue", () => {
      const n = agent.clearFollowUps();
      return { handled: true, output: n === 0 ? "No queued follow-ups." : `Cleared ${n} queued follow-up(s).` };
    }),
    { description: "Cancel queued follow-up prompts", builtin: true, midTurn: true },
  );
  host.commands.register(
    "perm",
    async (cmdArgs) => {
      const arg = cmdArgs.trim().toLowerCase();
      if (arg === "") {
        // Mid-turn the keyboard belongs to the steering line, and the reply is still streaming.
        if (!ui.rawTty || agent.running) {
          const rows = PERMISSION_MODES.map(
            (m) => `  ${m === session.permissionMode ? "*" : " "} ${m.padEnd(10)} ${PERMISSION_MODE_DESC[m]}`,
          );
          return { handled: true, output: `Permission mode: ${session.permissionMode}\n${rows.join("\n")}\nSet with: /perm <${PERMISSION_MODES.join("|")}>` };
        }
        ui.releaseReader();
        const items = PERMISSION_MODES.map((m) => ({
          value: m,
          label: m,
          hint: PERMISSION_MODE_DESC[m],
        }));
        const defIdx = Math.max(0, PERMISSION_MODES.indexOf(session.permissionMode));
        try {
          const picked = (await interactiveSelect(
            ui.deps.stdin,
            ui.deps.stdout,
            "Permission mode",
            items,
            defIdx,
            ui.color,
            {
              subtitle: `Current: ${session.permissionMode} · tip: press Shift+Tab in the composer to cycle`,
              footer: "↑/↓ move · 1-4 jump · enter select · esc cancel",
              framed: true,
              signal: ui.stop.signal,
            },
          )) as PermissionMode;
          session.setPermissionMode(picked);
          return { handled: true, output: `Permission mode set to ${picked} — ${PERMISSION_MODE_DESC[picked]}.` };
        } catch (e) {
          if (e instanceof PromptCancelledError) return { handled: true, output: `Permission mode unchanged (${session.permissionMode}).` };
          throw e;
        }
      }
      if (!(PERMISSION_MODES as readonly string[]).includes(arg)) {
        return {
          handled: true,
          output: `Usage: /perm [${PERMISSION_MODES.join("|")}] (current: ${session.permissionMode})`,
        };
      }
      const next = arg as PermissionMode;
      session.setPermissionMode(next);
      return { handled: true, output: `Permission mode set to ${next} — ${PERMISSION_MODE_DESC[next]}.` };
    },
    { description: "Switch permission mode", argumentHint: "[strict|ask|auto-edit|auto]", builtin: true, midTurn: true },
  );
  // Modes and the permission posture are Karsa's; Claude's own settings decide what may run.
  if (!session.native) registerUnavailable(host.commands, session.engine.label, ["perm"]);
  host.commands.register(
    "paste",
    async (cmdArgs) => {
      const clipped = await readClipboardImageAsync(sessionOutputsDir(session.dir), {
        maxBytes: imageByteLimitForConfig(loaded.config),
        now: ui.deps.now,
        ...(ui.deps.platform ? { platform: ui.deps.platform } : {}),
      });
      if (!clipped.ok) return { handled: true, output: clipped.error };
      const quoted = /\s/.test(clipped.path) ? `"${clipped.path}"` : clipped.path;
      const caption = cmdArgs.trim();
      return {
        handled: true,
        prompt: `image:${quoted}${caption ? ` ${caption}` : ""}`,
      };
    },
    { description: "Send an image from clipboard", argumentHint: "[caption]", builtin: true },
  );
  host.commands.register(
    "queue",
    async (cmdArgs) => {
      if (cmdArgs === "") return { handled: true, output: "Usage: /queue <message>" };
      // Idle: an ordinary turn, so nothing renders on top of the next composer.
      if (!agent.running) return { handled: true, prompt: cmdArgs };
      void host.followUp(cmdArgs).catch((e) => ui.warn(`queued follow-up failed: ${errorMessage(e)}`));
      return { handled: true, output: "(follow-up queued)" };
    },
    { description: "Queue a follow-up prompt", argumentHint: "<text>", builtin: true, midTurn: true },
  );
}
