// A raw-mode terminal made of two streams, for composer and picker tests.

import { PassThrough } from "node:stream";

export function fakeTty(columns = 80, rows = 30) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      stdin.isRaw = mode;
    },
  });
  let written = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  return { stdin, stdout, text: () => written, clear: () => void (written = "") };
}

/** Lets the stream deliver what was written to it. */
export const delivered = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * What the written text leaves on a terminal of this size, cell by cell with its style. Knows the
 * sequences the composer uses and throws on any other.
 */
export function virtualScreen(columns: number, rows: number) {
  type Cell = { ch: string; style: string };
  const blank = (): Cell => ({ ch: " ", style: "" });
  const blankRow = () => Array.from({ length: columns }, blank);
  const segmenter = new Intl.Segmenter();
  let grid = Array.from({ length: rows }, blankRow);
  let row = 0;
  let col = 0;
  /** The last column was written: the next character starts a new row. */
  let wrap = false;
  let style = "";
  let saved = { row: 0, col: 0, style: "" };

  const lineFeed = () => {
    if (row < rows - 1) row++;
    else grid = [...grid.slice(1), blankRow()];
  };
  const put = (ch: string) => {
    const width = Bun.stringWidth(ch);
    if (width === 0) return;
    if (wrap || col + width > columns) {
      col = 0;
      wrap = false;
      lineFeed();
    }
    for (let i = 0; i < width; i++) grid[row]![col + i] = { ch: i === 0 ? ch : "", style };
    col += width;
    if (col >= columns) {
      col = columns - 1;
      wrap = true;
    }
  };
  const sequence = (params: string, final: string) => {
    if (params.startsWith("?")) return;
    if (final === "m") {
      style = params === "" || params === "0" ? "" : `${style}<${params}>`;
      return;
    }
    if (final === "K" || final === "J") {
      for (let x = col; x < columns; x++) grid[row]![x] = blank();
      if (final === "J") for (let y = row + 1; y < rows; y++) grid[y] = blankRow();
      return;
    }
    const n = Math.max(1, Number(params));
    if (final === "A") row = Math.max(0, row - n);
    else if (final === "B") row = Math.min(rows - 1, row + n);
    else if (final === "C") col = Math.min(columns - 1, col + n);
    else throw new Error(`virtual screen: unknown sequence ESC [ ${params} ${final}`);
    wrap = false;
  };

  return {
    write(data: string): void {
      for (const m of data.matchAll(/\x1b([78])|\x1b\[([?0-9;]*)([A-Za-z])|([\r\n])|([^\x1b\r\n]+)/g)) {
        const [, cursor, params, final, newline, text] = m;
        if (cursor === "7") saved = { row, col, style };
        else if (cursor === "8") {
          ({ row, col, style } = saved);
          wrap = false;
        } else if (final !== undefined) sequence(params!, final);
        else if (newline !== undefined) {
          // The terminal turns a line feed into a new line, as it does with output processing on.
          if (newline === "\n") lineFeed();
          col = 0;
          wrap = false;
        } else for (const { segment } of segmenter.segment(text!)) put(segment);
      }
    },
    rows: (): string[] => grid.map((cells) => cells.map((c) => `${c.style}${c.ch}`).join("")),
    /** Each row as it is read: no styles, no trailing blanks. */
    lines: (): string[] => grid.map((cells) => cells.map((c) => c.ch).join("").trimEnd()),
    cursor: (): { row: number; col: number } => ({ row, col }),
  };
}

/**
 * A console that goes deaf for good once its input was paused (`resume()` delivers nothing again),
 * which is how a Windows console can behave. `calls` counts what reached the terminal itself.
 */
export function windowsTty(columns = 80, rows = 30) {
  const tty = fakeTty(columns, rows);
  const { stdin } = tty;
  const calls = { pause: 0, resume: 0, raw: [] as boolean[] };
  const pause = stdin.pause.bind(stdin);
  const resume = stdin.resume.bind(stdin);
  const setRawMode = stdin.setRawMode.bind(stdin);
  stdin.pause = () => {
    calls.pause++;
    return pause();
  };
  stdin.resume = () => {
    calls.resume++;
    return calls.pause === 0 ? resume() : stdin;
  };
  stdin.setRawMode = (mode: boolean) => {
    calls.raw.push(mode);
    setRawMode(mode);
  };
  return { ...tty, calls };
}
