// The terminal input of an interactive chat, taken once (raw mode on, one `data` listener) and given
// back once. Readers get `stream` instead of stdin: it looks like a raw TTY, and their `setRawMode`,
// `pause` and `resume` stop there. Toggling those on the real terminal between prompts can leave a
// Windows console delivering nothing at all.

import { PassThrough } from "node:stream";
import type { InStream } from "../deps";
import { hasEnded, type RawInStream } from "./prompt-base";

/** Caps typeahead buffered while no reader is active, preventing unbounded growth during long commands. */
export const MAX_HELD_BYTES = 256 * 1024;

export interface TtyInput {
  /** What every reader reads instead of stdin. */
  readonly stream: InStream;
  /** Gives the terminal back: listener off, paused, raw mode as it was. */
  close(): void;
}

export interface TtyInputOptions {
  /** Ctrl+C typed while nothing reads: raw mode sends no signal for it. */
  interrupt(): void;
  /** Lifecycle lines (`KARSA_DEBUG_INPUT`); never what was typed. */
  log?: ((line: string) => void) | undefined;
}

type Port = PassThrough & {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode(mode: boolean): void;
  nameReader(name: string): void;
};

/** Says who is about to read, for the debug log; nothing happens on a plain stream. */
export function nameReader(stdin: InStream, name: string): void {
  (stdin as Partial<Port>).nameReader?.(name);
}

/** Takes the terminal; `undefined` when it cannot be taken, and readers then use `stdin` itself. */
export function openTtyInput(stdin: InStream, opts: TtyInputOptions): TtyInput | undefined {
  const raw = stdin as RawInStream;
  const log = opts.log ?? (() => {});
  if (hasEnded(stdin)) return undefined;
  const wasRaw = raw.isRaw === true;
  try {
    // Before reading starts, so that no read is ever begun in cooked mode.
    raw.setRawMode?.(true);
  } catch {
    return undefined;
  }

  const port = new PassThrough() as Port;
  // Who reads, for the log. Kept over a pause: readline pauses and resumes around Tab completion.
  let reader = "unnamed";
  const pausePort = port.pause.bind(port);
  port.isTTY = true;
  port.isRaw = false;
  port.setRawMode = (mode) => {
    port.isRaw = mode;
  };
  port.nameReader = (name) => {
    reader = name;
    log(`acquire ${name}`);
  };
  // Every reader pauses its input when it is done: that is its release.
  port.pause = () => {
    log(`release ${reader}`);
    return pausePort();
  };

  let heldBytes = 0;
  let heldDropped = false;
  const onData = (chunk: Buffer | string): void => {
    const byteLen = Buffer.byteLength(chunk);
    const size = `bytes=${byteLen}`;
    const hasReader = (port.listenerCount("data") > 0 && !port.isPaused()) || port.listenerCount("readable") > 0;
    if (hasReader) {
      heldBytes = 0;
      heldDropped = false;
      log(`${size} owner=${reader}`);
    } else if (chunk.includes("\x03")) {
      log("ctrl+c with no reader");
      // As a terminal does on Ctrl+C, forget what was typed ahead.
      while (port.read() !== null);
      heldBytes = 0;
      heldDropped = false;
      opts.interrupt();
      return;
    } else {
      // The paused stream keeps it for the next reader, as a paused stdin would (up to MAX_HELD_BYTES).
      if (heldBytes + byteLen > MAX_HELD_BYTES) {
        if (!heldDropped) {
          heldDropped = true;
          log(`held buffer full (${MAX_HELD_BYTES} bytes): dropping excess input`);
        }
        return;
      }
      heldBytes += byteLen;
      log(`${size} owner=none (held)`);
    }
    if (!port.destroyed && !port.writableEnded) port.write(chunk);
  };
  const onEnd = (): void => {
    log("end of input");
    port.end();
  };
  const onClose = (): void => {
    if (!port.writableEnded) port.destroy();
  };
  // Back from Ctrl+Z (POSIX): the shell left the terminal in its own mode. The mode is remembered by
  // the runtime, so it is switched off first.
  const onContinue = (): void => {
    try {
      raw.setRawMode?.(false);
      raw.setRawMode?.(true);
      log("continued after suspend: raw mode set again");
    } catch {
      // The terminal is gone.
    }
  };

  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    process.off("exit", close);
    process.off("SIGCONT", onContinue);
    raw.removeListener("data", onData);
    raw.removeListener("end", onEnd);
    raw.removeListener("close", onClose);
    raw.pause?.();
    try {
      raw.setRawMode?.(wasRaw);
    } catch {
      // The terminal is gone.
    }
    log(`paused, raw ${wasRaw ? "on" : "off"}`);
  };

  log("raw on, reading the terminal");
  raw.on("data", onData);
  raw.on("end", onEnd);
  raw.on("close", onClose);
  raw.resume?.();
  process.on("exit", close);
  if (process.platform !== "win32") process.on("SIGCONT", onContinue);
  return { stream: port, close };
}
