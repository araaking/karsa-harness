// `/sessions`, `/new` and `/resume`.

import { formatListedSession, listStoredSessions, type ListedSession } from "../../store/session-list";
import { formatShortAge, shortCwd } from "./chat-format";
import type { ChatScope } from "./chat-scope";
import { errorMessage } from "../../deps";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import { noArgs } from "../../session/session-commands";
import { loadSessionForChat } from "../../store/session-store";
import { stripTerminalControls } from "../../../shared/terminal-text";

export function registerSessionCommands(scope: ChatScope): void {
  const { ui, loaded, host } = scope;
  const { session } = host;
  host.commands.register(
    "sessions",
    noArgs("sessions", async () => {
      const page = await listStoredSessions(loaded.home, { cwd: scope.cwd, offset: 0, limit: 50 });
      if (page.sessions.length === 0) return { handled: true, output: "No sessions for this folder yet." };
      return {
        handled: true,
        output: `${page.sessions.map((row) => stripTerminalControls(formatListedSession(row))).join("\n")}\nResume one with: /resume <id>  (or just /resume to pick interactively)`,
      };
    }),
    { description: "List this folder's sessions", builtin: true },
  );
  host.commands.register(
    "new",
    noArgs("new", () => {
      scope.switchTo = "new";
      return { handled: true, exit: true };
    }),
    { description: "Start a fresh session", builtin: true },
  );
  host.commands.register(
    "resume",
    async (cmdArgs) => {
      let ref = cmdArgs.trim();
      if (ref === "") {
        let page = await listStoredSessions(loaded.home, { cwd: scope.cwd, offset: 0, limit: 50 });
        let crossProject = false;
        if (page.sessions.length === 0) {
          page = await listStoredSessions(loaded.home, { offset: 0, limit: 50 });
          crossProject = true;
        }
        const candidates: ListedSession[] = page.sessions.filter((item) => item.sessionId !== session.sessionId);
        if (candidates.length === 0) {
          return { handled: true, output: "No other saved sessions found yet." };
        }
        if (!ui.rawTty) {
          return {
            handled: true,
            output: `${candidates.map((row) => stripTerminalControls(formatListedSession(row))).join("\n")}\nResume one with: /resume <id> (or /resume last)`,
          };
        }
        ui.releaseReader();
        try {
          const items = candidates.map((item) => {
            const age = formatShortAge(item.updatedAt, ui.deps.now());
            const title = item.title ? item.title.slice(0, 56) : "(untitled)";
            const proj = crossProject ? ` · ${shortCwd(item.cwd, ui.deps.homedir)}` : "";
            return { value: item.sessionId, label: `${item.sessionId}  ${title}`, hint: `${age}${proj}` };
          });
          ref = await interactiveSelect(ui.deps.stdin, ui.deps.stdout, "Resume which session?", items, 0, ui.color, {
            subtitle: crossProject ? "Showing sessions across all projects" : `Sessions in ${shortCwd(scope.cwd, ui.deps.homedir)}`,
            footer: "↑/↓ move · type to filter · enter resume · esc cancel",
            framed: true,
            signal: ui.stop.signal,
          });
        } catch (e) {
          if (e instanceof PromptCancelledError) return { handled: true, output: "Resume cancelled." };
          throw e;
        }
      }
      try {
        let note = "";
        scope.switchTo = await loadSessionForChat(loaded.home, scope.cwd, ref, (m) => (note = m));
        return { handled: true, exit: true, output: note };
      } catch (e) {
        return { handled: true, output: stripTerminalControls(`Could not resume "${ref}": ${errorMessage(e)}`) };
      }
    },
    { description: "Resume an earlier session", argumentHint: "[id|last]", builtin: true },
  );
}
