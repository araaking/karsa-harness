// The line typed while a turn runs, on a raw terminal: a pasted block stays one message, and what
// was typed but not submitted is kept for the next composer.

import { createPasteStore } from "../../ui/composer-pastes";
import { nextBoundary, previousBoundary, previousWord } from "../../ui/composer-text";
import type { InStream, OutStream } from "../../deps";
import { createKeyReader, type Key, type KeyReader } from "../../ui/keys";
import type { RawInStream } from "../../ui/prompt-base";
import { disableMode, enableMode } from "../../ui/terminal-state";
import { nameReader } from "../../ui/tty-input";
import { getColumns, windowLine, type TtyOutStream } from "../../ui/tui";

export interface SteerInput {
  /** Takes the terminal (raw mode); no-op when it already has it. */
  start(): void;
  /** Gives the terminal back, keeping what was typed. */
  stop(): void;
  /** Writes a line without losing what is being typed. */
  print(line: string): void;
  /** The part of the typed line around the cursor that fits in `width` columns. */
  view(width: number): string;
  /** What was typed and not submitted. */
  draft(): string;
}

export function createSteerInput(
  stdin: InStream,
  stdout: OutStream,
  /** `before` is called ahead of what is written here, so that output held elsewhere goes first. */
  on: { line(text: string): void; interrupt(): void; before?(): void },
): SteerInput {
  const rawIn = stdin as RawInStream;
  const out = stdout as TtyOutStream;
  const pastes = createPasteStore();
  let buf = "";
  let cursor = 0;
  let keys: KeyReader | undefined;
  let prevRaw = false;

  const shown = (text: string): string => pastes.shown(text).replaceAll("\n", "⏎ ");
  const windowed = (width: number) => {
    const before = shown(buf.slice(0, cursor));
    return windowLine(before + shown(buf.slice(cursor)), before.length, Math.max(8, width));
  };
  const redraw = (): void => {
    const view = windowed(getColumns(out) - 1);
    out.write(`\r\x1b[K${view.visible}\r${view.cursorCol > 0 ? `\x1b[${view.cursorCol}C` : ""}`);
  };
  const edit = (from: number, to: number, insert = ""): void => {
    if (from === to && insert === "") return;
    const append = from === buf.length && to === buf.length;
    buf = buf.slice(0, from) + insert + buf.slice(to);
    cursor = from + insert.length;
    // Appending only writes the new text, so output streamed on the same row is not erased.
    if (append && shown(buf).length < getColumns(out) - 1) out.write(shown(insert));
    else redraw();
  };
  const move = (to: number): void => {
    cursor = to;
    redraw();
  };

  const apply = (key: Key): void => {
    on.before?.();
    switch (key.type) {
      case "text":
        return edit(cursor, cursor, key.text);
      case "paste":
        return edit(cursor, cursor, pastes.add(key.text));
      case "newline":
        return edit(cursor, cursor, "\n");
      case "enter": {
        const line = pastes.expand(buf);
        buf = "";
        cursor = 0;
        out.write("\n");
        return on.line(line);
      }
      case "ctrl_c":
        return on.interrupt();
      case "backspace":
        return edit(cursor > 0 ? previousBoundary(buf, cursor) : cursor, cursor);
      case "delete":
        return edit(cursor, cursor < buf.length ? nextBoundary(buf, cursor) : cursor);
      case "ctrl_w":
      case "delete_word_left":
        return edit(previousWord(buf, cursor), cursor);
      case "ctrl_u":
        return edit(0, cursor);
      case "left":
        return move(cursor > 0 ? previousBoundary(buf, cursor) : 0);
      case "right":
        return move(cursor < buf.length ? nextBoundary(buf, cursor) : cursor);
      case "home":
        return move(0);
      case "end":
        return move(buf.length);
    }
  };
  const onData = (chunk: Buffer | string): void => keys?.push(chunk);

  return {
    start() {
      if (keys) return;
      prevRaw = rawIn.isRaw === true;
      try {
        rawIn.setRawMode?.(true);
      } catch {
        return; // The terminal is gone: no raw mode, so no steering.
      }
      keys = createKeyReader((batch) => {
        for (const key of batch) if (keys) apply(key);
      });
      on.before?.();
      enableMode(out, "bracketedPaste");
      nameReader(stdin, "steering");
      rawIn.on("data", onData);
      rawIn.resume?.();
      if (buf !== "") redraw();
    },
    stop() {
      if (!keys) return;
      keys.dispose();
      keys = undefined;
      rawIn.removeListener("data", onData);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore already-closed stream teardown errors.
      }
      rawIn.pause?.();
      on.before?.();
      out.write(disableMode(out, "bracketedPaste"));
    },
    print(line) {
      on.before?.();
      out.write(`\r\x1b[K${line}\n`);
      if (buf !== "") redraw();
    },
    view: (width) => (buf === "" ? "" : windowed(width).visible),
    draft: () => pastes.expand(buf),
  };
}
