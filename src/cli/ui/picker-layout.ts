// How a picker fits its text and options into the terminal.

import { visibleLength, type TtyOutStream } from "./tui";

const DEFAULT_ROWS = 30;

/** Breaks text into rows of at most `width` columns, keeping every character (tabs as spaces). */
export function hardWrap(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    let row = "";
    let used = 0;
    for (const ch of line.replaceAll("\t", "    ")) {
      const w = visibleLength(ch);
      if (used + w > width && row !== "") {
        rows.push(row);
        row = "";
        used = 0;
      }
      row += ch;
      used += w;
    }
    rows.push(row);
  }
  return rows;
}

export const terminalRows = (out: TtyOutStream): number => (out.rows && out.rows > 0 ? out.rows : DEFAULT_ROWS);

/** The rows of a list that fit in `room` screen rows, grown from the cursor. */
export function visibleRange(heights: readonly number[], cursor: number, room: number, max: number): [number, number] {
  let start = cursor;
  let end = cursor + 1;
  let used = heights[cursor] ?? 1;
  const fits = (i: number) => end - start < max && used + heights[i]! <= room;
  for (;;) {
    const down = end < heights.length && fits(end);
    if (down) used += heights[end++]!;
    const up = start > 0 && fits(start - 1);
    if (up) used += heights[--start]!;
    if (!down && !up) return [start, end];
  }
}
