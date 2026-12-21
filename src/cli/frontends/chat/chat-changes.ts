// The dim line after a turn that changed files. Counted in the background, so the composer never
// waits for it; dropped when the user already sent the next line.

import type { ChatScope } from "./chat-scope";
import { isPromptLabel } from "../../store/checkpoints";
import type { Notices } from "../../ui/notices";
import { changesSince } from "../../session/workspace-diff";

export function watchChanges(scope: ChatScope, notices: Notices) {
  const { ui, loaded, host } = scope;
  const { session } = host;
  let cycles = 0;
  let usedTools = false;
  let turn = 0;
  let reported: string | undefined;
  session.agent.subscribe((event) => {
    if (event.type === "agent_start") cycles++;
    else if (event.type === "tool_execution_start") usedTools = true;
  });
  const report = async (mine: number, prompts: number): Promise<void> => {
    const list = (await session.listCheckpoints()).filter((c) => isPromptLabel(c.label));
    // No new snapshot means checkpoints are off or disabled. With queued follow-ups the turn took
    // one per prompt: compare with the first.
    if (mine !== turn || ui.leaving || !list[0] || list[0].ref === reported) return;
    reported = list[0].ref;
    const base = list[Math.min(prompts, list.length) - 1]!;
    const summary = await changesSince({ loaded, deps: ui.deps, cwd: scope.cwd, session, color: ui.color }, base.ref);
    if (summary !== undefined && mine === turn && !ui.leaving) notices.push(ui.s.dim(`${summary} (/diff to see them)`));
  };
  return {
    /** A line was submitted: a count still running is stale. */
    begin(): void {
      turn++;
      cycles = 0;
      usedTools = false;
    },
    /** The turn ended. */
    end(): void {
      // Only a tool can have changed a file.
      if (!ui.rawTty || ui.leaving || !usedTools || cycles === 0) return;
      void report(turn, cycles).catch(() => {});
    },
  };
}
