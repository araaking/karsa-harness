// Line input of `karsa acp`: newline-delimited JSON-RPC from a byte or text stream.

import type { InStream } from "../../deps";

/** A longer line is refused, so one broken or hostile message cannot grow the buffer without end. */
export const MAX_LINE_CHARS = 64 * 1024 * 1024;

export interface LineSource {
  lines: AsyncIterable<string>;
  /** Ends the input early (an interrupt); the lines iterator then finishes. */
  stop(): void;
  readonly ended: boolean;
}

export interface LineSourceOptions {
  maxLineChars?: number;
  /** Called once for each line that was dropped because it is too long. */
  onOversize?(maxLineChars: number): void;
}

/** Splits a UTF-8 stream into lines on `\n` (a trailing `\r` is dropped). A last line without a newline is still delivered at EOF. */
export function createLineSource(stdin: InStream, options: LineSourceOptions = {}): LineSource {
  const max = options.maxLineChars ?? MAX_LINE_CHARS;
  let stop!: () => void;
  const stopped = new Promise<"stop">((resolve) => {
    stop = () => resolve("stop");
  });
  let ended = false;
  async function* lines(): AsyncGenerator<string> {
    stdin.setEncoding?.("utf8");
    const iterator = (stdin as AsyncIterable<string | Uint8Array>)[Symbol.asyncIterator]();
    const decoder = new TextDecoder();
    // The line being read, in the pieces it arrived in: joined once, so a long line stays linear.
    let pieces: string[] = [];
    let length = 0;
    let dropping = false;
    const add = (piece: string): void => {
      if (dropping || piece === "") return;
      length += piece.length;
      if (length <= max) {
        pieces.push(piece);
        return;
      }
      dropping = true;
      pieces = [];
      options.onOversize?.(max);
    };
    const take = (): string => {
      const line = pieces.join("");
      pieces = [];
      length = 0;
      return line;
    };
    let atEof = false;
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), stopped]);
        if (next === "stop") break;
        if (next.done) {
          atEof = true;
          break;
        }
        const chunk = next.value;
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", start)) {
          add(text.slice(start, i));
          start = i + 1;
          const line = take();
          if (dropping) dropping = false;
          else yield line.endsWith("\r") ? line.slice(0, -1) : line;
        }
        add(text.slice(start));
      }
      const rest = take();
      if (atEof && !dropping && rest.trim() !== "") yield rest;
    } finally {
      ended = true;
      try {
        void Promise.resolve(iterator.return?.()).catch(() => {});
      } catch {
        // ignore
      }
    }
  }
  return {
    lines: lines(),
    stop,
    get ended() {
      return ended;
    },
  };
}
