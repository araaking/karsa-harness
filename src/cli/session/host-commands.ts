// The slash commands every front-end gets from its session host: nothing in them needs a terminal.
// `/undo`, `/checkpoints` and `/diff` are registered only where the session takes checkpoints.

import { DEFAULT_COMPACTION } from "../../config";
import { DEFAULT_COMPACTION_SETTINGS, estimateMessagesChars } from "../../core";
import { stripTerminalControls } from "../../shared/terminal-text";
import { errorMessage, type CliDeps } from "../deps";
import type { LoadedConfig, Session } from "./session";
import { noArgs, type CommandRegistry } from "./session-commands";
import { workspaceDiffText } from "./workspace-diff";

export interface HostCommandInputs {
  registry: CommandRegistry;
  session: Session;
  loaded: LoadedConfig;
  deps: CliDeps;
  cwd: string;
  checkpoints: boolean;
  /** The front-end shows ANSI colour. */
  color: boolean;
}

export function registerHostCommands(i: HostCommandInputs): void {
  const { registry, session, loaded } = i;
  const { agent } = session;
  registry.register(
    "plan",
    (args) => {
      const arg = args.trim().toLowerCase();
      if (arg === "off") {
        session.setPlanMode(false);
        return { handled: true, output: "Plan mode disabled." };
      }
      if (arg === "on" || arg === "") {
        session.setPlanMode(true);
        return { handled: true, output: "Plan mode enabled: mutating tools are blocked until /plan off." };
      }
      if (arg === "status") {
        return { handled: true, output: `Plan mode is ${session.planMode ? "on" : "off"}.` };
      }
      return { handled: true, output: "Usage: /plan [on|off|status]" };
    },
    { description: "Toggle read-only plan mode", argumentHint: "[on|off]", builtin: true, midTurn: true },
  );
  registry.register(
    "compact",
    async (focus) => {
      if (!(loaded.config.compaction?.enabled ?? DEFAULT_COMPACTION.enabled)) {
        return { handled: true, output: "Compaction is disabled in config.toml ([compaction] enabled = false)." };
      }
      const overCap = await session.overSpendCap();
      if (overCap !== undefined) return { handled: true, output: overCap };
      const beforeMsgs = agent.messages.length;
      const tokens = () => Math.round(estimateMessagesChars(agent.messages) / 4).toLocaleString("en-US");
      const beforeTok = tokens();
      let dropped = 0;
      const off = agent.subscribe((event) => {
        if (event.type === "compaction") dropped = event.droppedMessages;
      });
      const done = await agent.compactNow(focus === "" ? undefined : { focus }).finally(off);
      if (done) {
        return {
          handled: true,
          output: `Conversation compacted. (dropped ${dropped} messages, ~${beforeTok} -> ~${tokens()} tokens)`,
        };
      }
      const keepRecent = loaded.config.compaction?.keepRecent ?? DEFAULT_COMPACTION_SETTINGS.keepRecent;
      if (beforeMsgs <= keepRecent) {
        return {
          handled: true,
          output: `Nothing to compact yet: history has ${beforeMsgs} message${beforeMsgs === 1 ? "" : "s"} (keeps the newest ${keepRecent}).`,
        };
      }
      return { handled: true, output: "Nothing to compact (compacting would not shrink the history)." };
    },
    { description: "Compact the earlier conversation", argumentHint: "[what to keep]", builtin: true },
  );
  if (!i.checkpoints) return;
  registry.register(
    "undo",
    noArgs("undo", async () => {
      try {
        const r = await session.undo();
        return {
          handled: true,
          output:
            `Undid to checkpoint "${stripTerminalControls(r.label)}" (${r.ref.slice(0, 8)}); removed ${r.removedUntracked} untracked file(s).` +
            (r.safetyRef ? ` A safety checkpoint of the undone state was kept (${r.safetyRef.slice(0, 8)}).` : ""),
        };
      } catch (e) {
        return { handled: true, output: `Undo failed: ${stripTerminalControls(errorMessage(e))}` };
      }
    }),
    { description: "Restore workspace to before the last prompt", builtin: true },
  );
  registry.register(
    "checkpoints",
    noArgs("checkpoints", async () => {
      const list = await session.listCheckpoints();
      if (list.length === 0) return { handled: true, output: "No checkpoints yet for this session." };
      return { handled: true, output: list.map((c, n) => `${n + 1}. ${c.ref.slice(0, 8)}  ${stripTerminalControls(c.label)}`).join("\n") };
    }),
    { description: "List workspace checkpoints", builtin: true },
  );
  registry.register(
    "diff",
    async (args) => {
      const arg = args.trim().toLowerCase();
      if (arg !== "" && arg !== "all") return { handled: true, output: "Usage: /diff [all]" };
      return { handled: true, output: await workspaceDiffText(i, arg === "all") };
    },
    { description: "Show what changed in the workspace", argumentHint: "[all]", builtin: true },
  );
}
