// The rows of the composer frame: the input buffer, windowed around the cursor, and the slash menu.

import { stripTerminalControls } from "../../shared/terminal-text";
import type { PasteStore } from "./composer-pastes";
import type { SlashMenuItem } from "./composer-types";
import { highlightRow, splitRow, truncateVisible, visibleLength, windowLine } from "./tui";

const MAX_MENU_ROWS = 8;
const MAX_INPUT_ROWS = 8;

export interface InputView {
  buf: string;
  cursor: number;
  prompt: string;
  placeholder: string;
  pastes: PasteStore;
  dim(text: string): string;
}

/** One logical line as a row of at most `max` columns; only the text near the cursor is measured. */
function windowRow(line: string, col: number, max: number, pastes: PasteStore) {
  const reach = 2 * max + 16;
  let from = Math.max(0, col - reach);
  let to = Math.min(line.length, col + reach);
  if (from > 0 && (line.charCodeAt(from) & 0xfc00) === 0xdc00) from++;
  if (to < line.length && (line.charCodeAt(to - 1) & 0xfc00) === 0xd800) to--;
  const before = pastes.shown(line.slice(from, col));
  return windowLine(before + pastes.shown(line.slice(col, to)), before.length, max);
}

export function inputRows(input: InputView, width: number) {
  const { buf, cursor, prompt, placeholder, pastes, dim } = input;
  const promptWidth = visibleLength(prompt);
  const indent = " ".repeat(promptWidth);
  const max = Math.max(8, width - promptWidth);
  if (buf === "") {
    return {
      rows: [`${prompt}${dim(truncateVisible(placeholder, max))}`],
      cursorRow: 0,
      cursorCol: 0,
      clipped: visibleLength(placeholder) > max,
    };
  }
  const lines = buf.split("\n");
  let current = 0;
  let col = cursor;
  while (col > lines[current]!.length) col -= lines[current++]!.length + 1;
  const first = Math.max(0, Math.min(current - Math.floor(MAX_INPUT_ROWS / 2), lines.length - MAX_INPUT_ROWS));
  const last = Math.min(lines.length, first + MAX_INPUT_ROWS);
  const rows: string[] = [];
  let cursorRow = 0;
  let cursorCol = 0;
  let clipped = false;
  if (first > 0) rows.push(dim(`${indent}… ${first} more line${first === 1 ? "" : "s"} above`));
  for (let i = first; i < last; i++) {
    const win = windowRow(lines[i]!, i === current ? col : 0, max, pastes);
    if (i === current) {
      cursorRow = rows.length;
      cursorCol = win.cursorCol;
    }
    clipped ||= win.clippedLeft || win.clippedRight;
    rows.push(`${i === 0 ? prompt : indent}${win.visible}`);
  }
  const below = lines.length - last;
  if (below > 0) rows.push(dim(`${indent}… ${below} more line${below === 1 ? "" : "s"} below`));
  return { rows, cursorRow, cursorCol, clipped };
}

export function menuRows(items: SlashMenuItem[], menuIndex: number, width: number, color: boolean): string[] {
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const rows: string[] = [];
  const start =
    items.length <= MAX_MENU_ROWS
      ? 0
      : Math.max(0, Math.min(menuIndex - Math.floor(MAX_MENU_ROWS / 2), items.length - MAX_MENU_ROWS));
  const end = Math.min(items.length, start + MAX_MENU_ROWS);
  const labelCol = Math.min(30, Math.max(...items.slice(start, end).map((it) => visibleLength(it.label)), 10));
  for (let i = start; i < end; i++) {
    const item = items[i]!;
    const label = stripTerminalControls(item.label);
    const pad = " ".repeat(Math.max(0, labelCol - visibleLength(label)));
    const rawDesc = stripTerminalControls(item.description ?? "");
    const descBudget = Math.max(0, width - 4 - labelCol - 2);
    const descPlain = rawDesc && descBudget >= 8 ? truncateVisible(rawDesc, descBudget) : "";
    if (i === menuIndex) {
      rows.push(highlightRow(`❯ ${label}${pad}${descPlain ? `  ${descPlain}` : ""}`, width, color, "blue"));
    } else {
      rows.push(truncateVisible(`  ${label}${pad}${descPlain ? `  ${dim(descPlain)}` : ""}`, width));
    }
  }
  const keys = "  ↑/↓ move · Tab fill · Enter run · Esc hide";
  rows.push(
    items.length > MAX_MENU_ROWS
      ? splitRow(dim(keys), dim(`${menuIndex + 1}/${items.length}`), width)
      : dim(truncateVisible(keys, width)),
  );
  return rows;
}
