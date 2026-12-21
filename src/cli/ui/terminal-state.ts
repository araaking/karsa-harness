// Terminal modes the CLI switches on (hidden cursor, bracketed paste), tracked so that every way
// out of the process switches them off again.

import type { OutStream } from "../deps";

const MODES = {
  hiddenCursor: { on: "\x1b[?25l", off: "\x1b[?25h" },
  bracketedPaste: { on: "\x1b[?2004h", off: "\x1b[?2004l" },
} as const;

export type TerminalMode = keyof typeof MODES;

const active = new Map<OutStream, Set<TerminalMode>>();
let hooked = false;

export function enableMode(out: OutStream, mode: TerminalMode): void {
  if (!hooked) {
    hooked = true;
    process.on("exit", restoreTerminal);
  }
  const modes = active.get(out) ?? new Set<TerminalMode>();
  modes.add(mode);
  active.set(out, modes);
  out.write(MODES[mode].on);
}

/** The sequence that switches `mode` off; the caller writes it together with its own last frame. */
export function disableMode(out: OutStream, mode: TerminalMode): string {
  const modes = active.get(out);
  modes?.delete(mode);
  if (modes?.size === 0) active.delete(out);
  return MODES[mode].off;
}

export function restoreTerminal(): void {
  for (const [out, modes] of active) {
    try {
      for (const mode of modes) out.write(MODES[mode].off);
    } catch {
      // The terminal is gone; nothing left to restore.
    }
  }
  active.clear();
}
