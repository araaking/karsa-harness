// The `KARSA_DEBUG_INPUT=1` log of the terminal input's lifecycle, for reports of a dead keyboard.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { inputDebugLogPath } from "../../config";

/** Appends timestamped lines; a log that cannot be written never breaks the chat. */
export function createInputDebugLog(home: string, now: () => number): (line: string) => void {
  const path = inputDebugLogPath(home);
  return (line) => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, `${new Date(now()).toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // Diagnostics only.
    }
  };
}
