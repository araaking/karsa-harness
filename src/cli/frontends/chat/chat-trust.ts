// The "Folder access" question for a folder that has project files and no trust decision yet.

import { homedir } from "node:os";
import { isFolderTrusted, setFolderTrusted } from "../../../config";
import { findTrustRoot } from "../../../prompt";
import { stripTerminalControls } from "../../../shared/terminal-text";
import type { ChatUi } from "./chat-ui";
import { errorMessage } from "../../deps";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import { inspectProjectTrustFiles } from "../../session/session-toolset";

export interface FolderTrustPrompt {
  ask(targetCwd: string): Promise<"ok" | "exit" | "interrupt">;
  /** Project roots the user chose not to trust this time. */
  skipped: ReadonlySet<string>;
}

export function createFolderTrustPrompt(ui: ChatUi, home: string): FolderTrustPrompt {
  const { deps } = ui;
  const promptedTrustRoots = new Set<string>();
  const untrustedSkippedRoots = new Set<string>();
  const ask = async (targetCwd: string): Promise<"ok" | "exit" | "interrupt"> => {
    if (!ui.rawTty || deps.env.KARSA_TRUST_PROJECT === "1") return "ok";
    const userHome = deps.homedir ?? homedir();
    const root = findTrustRoot(targetCwd, userHome);
    if (promptedTrustRoots.has(root)) return "ok";
    if (isFolderTrusted(home, root, deps.platform)) return "ok";
    const found = inspectProjectTrustFiles(targetCwd, userHome);
    if (!found.any) return "ok";
    promptedTrustRoots.add(root);
    const itemsFound: string[] = [];
    if (found.instructions) itemsFound.push("AGENTS.md");
    if (found.rules) itemsFound.push(".agents/rules");
    if (found.skills) itemsFound.push(".agents/skills");
    if (found.commands) itemsFound.push(".agents/commands");
    if (found.mcp) itemsFound.push(".agents/mcp.toml");
    const listed =
      itemsFound.length > 1
        ? `${itemsFound.slice(0, -1).join(", ")} and ${itemsFound[itemsFound.length - 1]}`
        : itemsFound[0]!;
    ui.releaseReader();
    const offSignals = deps.interrupts?.((signal) => ui.stopBySignal(signal === "SIGTERM" || signal === "SIGHUP" ? signal : "SIGINT"));
    try {
      const choice = await interactiveSelect(
        deps.stdin,
        deps.stdout,
        "Folder access",
        [
          { value: "trust", label: "Trust and continue" },
          { value: "skip", label: "Continue without trusting" },
          { value: "exit", label: "Exit" },
        ],
        1,
        ui.color,
        {
          subtitle: stripTerminalControls(root),
          body: `Trust this folder? Karsa can load its ${listed}. Project settings can affect agent behavior and MCP commands. Continue only if you trust these files. Your trust decision will be saved.`,
          footer: "enter continue · esc exit",
          framed: true,
          clearOnDone: true,
          numbered: true,
          showDefaultTag: false,
          accent: "amber",
          confirm: "enter",
          signal: ui.stop.signal,
        },
      );
      if (choice === "exit") return "exit";
      if (choice === "trust") {
        try {
          setFolderTrusted(home, root, true, deps.platform);
        } catch (e) {
          ui.warn(`Could not save folder trust: ${errorMessage(e)}`);
          untrustedSkippedRoots.add(root);
        }
        return "ok";
      }
      untrustedSkippedRoots.add(root);
      return "ok";
    } catch (e) {
      if (e instanceof PromptCancelledError) return e.reason === "ctrl_c" ? "interrupt" : "exit";
      throw e;
    } finally {
      offSignals?.();
    }
  };
  return { ask, skipped: untrustedSkippedRoots };
}
