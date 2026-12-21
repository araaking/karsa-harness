// Runs one turn; on an interactive terminal, what is typed meanwhile steers it.

import type { ChatScope } from "./chat-scope";
import { createSteerInput } from "./chat-steer";
import { parseSlashInput } from "../../session/commands";
import { errorMessage } from "../../deps";

// Live steering while a turn runs on an interactive terminal (never on piped stdin, where
// buffered lines like "/exit" belong to the main prompt loop).
export async function runTurnWithSteering(scope: ChatScope, start: () => Promise<unknown>): Promise<void> {
  const { ui, host } = scope;
  const { agent } = host.session;
  const { deps, reader } = ui;
  if (deps.stdin.isTTY !== true) {
    await start();
    return;
  }
  let active = true;
  let paused = 0;
  /** `print` shows the answer to a submitted line. */
  const submit = (typed: string, print: (line: string) => void): void => {
    const trimmed = typed.trim();
    if (trimmed === "") return;
    const sl = parseSlashInput(trimmed);
    if (sl?.name === "queue" && sl.args !== "") {
      void host.followUp(sl.args).catch((e) => ui.warn(`queued follow-up failed: ${errorMessage(e)}`));
      print("(follow-up queued)");
    } else if (sl?.name === "dequeue") {
      const n = agent.clearFollowUps();
      print(n === 0 ? "No queued follow-ups." : `Cleared ${n} queued follow-up(s).`);
    } else {
      host.steer(trimmed);
      print("(steer queued)");
    }
  };

  const raw = ui.rawTty
    ? createSteerInput(deps.stdin, deps.stdout, {
        line: (typed) => submit(typed, (line) => raw!.print(line)),
        interrupt: () => ui.onInterrupt(),
      })
    : undefined;
  // A terminal without raw mode (no `setRawMode`) is read line by line.
  let steerCtl: AbortController | undefined;
  const pumpLines = () => {
    if (!active || paused > 0 || steerCtl !== undefined || ui.leaving || scope.switchTo !== undefined) return;
    const ctl = new AbortController();
    steerCtl = ctl;
    let line: Promise<string | undefined>;
    try {
      line = reader.readLine("", ctl.signal);
    } catch {
      return; // The terminal is gone: no raw mode, so no steering.
    }
    void line.then((typed) => {
      if (steerCtl === ctl) steerCtl = undefined;
      if (typed === undefined || ctl.signal.aborted || !active) return;
      submit(typed, (text) => reader.print(text, deps.stdout));
      pumpLines();
    });
  };
  const pump = raw
    ? () => {
        ui.releaseReader(); // an `ask_user` answer may have left the line reader on stdin
        raw.start();
      }
    : pumpLines;
  const halt = () => {
    raw?.stop();
    steerCtl?.abort();
    steerCtl = undefined;
  };
  ui.steerPause = () => {
    paused++;
    halt();
  };
  ui.steerResume = () => {
    paused = Math.max(0, paused - 1);
    if (active && paused === 0 && !ui.leaving) pump();
  };
  ui.steerView = raw && ((width) => raw.view(width));
  pump();
  try {
    await start();
  } finally {
    active = false;
    halt();
    if (raw && raw.draft() !== "") {
      ui.draft = raw.draft();
      deps.stdout.write("\n");
    }
    ui.steerPause = undefined;
    ui.steerResume = undefined;
    ui.steerView = undefined;
  }
}
