// What a session does about text from outside (see src/permissions/outside.ts): which memory tools it
// concerns, whether a resumed session already holds such text, and what a review is not shown.

import type { LogEnvelope, Tool } from "../../core";
import { bringsOutsideText } from "../../permissions";
import { isRecord } from "../../shared/is-record";
import { SUBAGENT_TOOL } from "./subagent";

/** The memory tools that save, among those that need no question (one that cannot be undone always asks). */
export function lastingMemoryTools(memoryTools: readonly Tool[]): ReadonlySet<string> {
  return new Set(memoryTools.filter((t) => !t.irreversible && !t.readOnly).map((t) => t.name));
}

/** `bringsOutsideText` for a call as the model wrote it. */
export function callBringsOutsideText(tool: string, args: unknown): boolean {
  const command = tool === "bash" && isRecord(args) && typeof args.command === "string" ? args.command : undefined;
  return bringsOutsideText(tool, command);
}

/** Whether a stored session has read such text. Its log does not say what a child read, so one counts. */
export function resumedWithOutsideText(entries: readonly LogEnvelope[]): boolean {
  return entries.some((e) => {
    if (e.type !== "tool/call" || !isRecord(e.data) || typeof e.data.name !== "string") return false;
    return e.data.name === SUBAGENT_TOOL || callBringsOutsideText(e.data.name, e.data.args);
  });
}
