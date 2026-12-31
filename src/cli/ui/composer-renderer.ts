// Terminal frame rendering and chrome caching for the interactive chat composer.

import { stripTerminalControls } from "../../shared/terminal-text";
import { inputRows, menuRows } from "./composer-frame";
import type { PasteStore } from "./composer-pastes";
import type { ComposerNotice, ComposerState } from "./composer-state";
import type { ChatInputOptions } from "./composer-types";
import { getColumns, hairline, rightAlignRow, splitRow, truncateVisible, visibleLength } from "./tui";

export interface ComposerRenderer {
  readonly syncStart: string;
  readonly syncEnd: string;
  readonly indent: string;
  toFrameTop(): string;
  render(state: ComposerState): void;
  invalidateFooter(): void;
  invalidateChrome(): void;
  resetFrame(): void;
}

export function createComposerRenderer(
  opts: Pick<
    ChatInputOptions,
    "stdout" | "prompt" | "color" | "placeholder" | "getMetaRight" | "getFooterLeft" | "getFooterRight" | "getFooter"
  >,
  pastes: PasteStore,
): ComposerRenderer {
  const { stdout, prompt, color } = opts;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const cyan = (s: string) => (color ? `\x1b[36m${s}\x1b[0m` : s);
  const promptWidth = visibleLength(prompt);
  const indent = " ".repeat(promptWidth);
  const placeholder = opts.placeholder ?? "Ask anything, or type / for commands…";
  const syncStart = color ? "\x1b[?2026h" : "";
  const syncEnd = color ? "\x1b[?2026l" : "";

  let drawnFrame = false;
  let prevBelow = false;
  let prevClipped = false;
  let prevRowCount = 1;
  let prevStatusNotice: ComposerNotice | undefined;
  let cachedWidth = 0;
  let cachedRule = "";
  let cachedMetaLine: string | undefined;
  let cachedFooterRow = "";
  let footerDirty = true;
  /** The rows on screen and the size they were drawn for; unset when the next draw must be a whole one. */
  let onScreen: { lines: string[]; width: number; height: number | undefined } | undefined;

  // The cursor position saved at the top of the frame; redraws clear from there.
  const toFrameTop = () => (drawnFrame ? "\x1b8\r\x1b[J" : "\r\x1b[J");
  const toRow = (row: number) => (row > 0 ? `\x1b8\x1b[${row}B` : "\x1b8");

  const computeChrome = (width: number): void => {
    if (width !== cachedWidth) {
      cachedWidth = width;
      cachedRule = hairline(width, color);
      const metaRaw = opts.getMetaRight?.() ?? "";
      cachedMetaLine = metaRaw !== "" ? rightAlignRow(metaRaw, width) : undefined;
      footerDirty = true;
    }
    if (footerDirty) {
      footerDirty = false;
      const rightRaw = opts.getFooterRight?.() ?? "";
      if (opts.getFooterLeft || opts.getFooterRight) {
        const leftRaw = opts.getFooterLeft?.() ?? "";
        cachedFooterRow = leftRaw !== "" || rightRaw !== "" ? splitRow(leftRaw, rightRaw, width) : "";
      } else if (opts.getFooter) {
        const footer = opts.getFooter();
        cachedFooterRow = footer !== "" ? truncateVisible(footer, width) : "";
      } else {
        cachedFooterRow = "";
      }
    }
  };

  return {
    syncStart,
    syncEnd,
    indent,
    toFrameTop,

    render(state: ComposerState): void {
      const width = getColumns(stdout);
      const items = state.currentItems();
      const showMenu = items.length > 0;
      const input = inputRows({ buf: state.buf, cursor: state.cursor, prompt, placeholder, pastes, dim }, width);
      const cursorMove = `\r${promptWidth + input.cursorCol > 0 ? `\x1b[${promptWidth + input.cursorCol}C` : ""}`;

      // Fast path: repaint ONLY the input line when typing unclipped plain text with no dropdown,
      // notice transition, footer change, or terminal resize (cuts ~10x bytes and eliminates `\x1b[J` flicker).
      if (
        drawnFrame &&
        !showMenu &&
        !prevBelow &&
        !prevClipped &&
        !input.clipped &&
        input.rows.length === 1 &&
        prevRowCount === 1 &&
        !footerDirty &&
        state.statusNotice === prevStatusNotice &&
        state.statusNotice === undefined &&
        width === cachedWidth
      ) {
        stdout.write(`${syncStart}\r\x1b[K${input.rows[0]}${cursorMove}${syncEnd}`);
        // Above the input are the rule and, when there is one, the meta bar.
        if (onScreen) onScreen.lines[cachedMetaLine !== undefined ? 2 : 1] = input.rows[0]!;
        return;
      }

      computeChrome(width);
      let below: string[] = [];
      if (showMenu) {
        below = menuRows(items, state.menuIndex, width, color);
      } else if (state.statusNotice) {
        const rightRaw = opts.getFooterRight?.() ?? "";
        const dot = state.statusNotice.tone === "amber" ? (color ? `\x1b[33m●\x1b[0m` : "●") : cyan("●");
        const text = stripTerminalControls(state.statusNotice.text);
        const left = `${dot} ${state.statusNotice.tone === "amber" ? text : dim(text)}`;
        below = [splitRow(left, rightRaw, width)];
      } else if (cachedFooterRow !== "") {
        below = [cachedFooterRow];
      }

      const lines: string[] = [];
      if (cachedMetaLine !== undefined) lines.push(cachedMetaLine);
      lines.push(cachedRule);
      const cursorRow = lines.length + input.cursorRow;
      lines.push(...input.rows, cachedRule, ...below);

      // A row can be written on its own only when each line is one row and the whole frame is on screen.
      const height = stdout.rows;
      const addressable =
        height !== undefined &&
        lines.length <= height &&
        (stdout.columns ?? width) >= width &&
        !lines.some((line) => line.includes("\n"));
      const old =
        addressable && onScreen?.width === width && onScreen.height === height && onScreen.lines.length === lines.length
          ? onScreen.lines
          : undefined;
      if (old) {
        let changed = "";
        for (const [i, line] of lines.entries()) if (line !== old[i]) changed += `${toRow(i)}\r\x1b[K${line}`;
        stdout.write(`${syncStart}${changed}${toRow(cursorRow)}${cursorMove}${syncEnd}`);
      } else {
        // Scroll first, then save the top of the frame, so drawing it cannot move the saved position.
        const room = lines.length - 1;
        const anchor = `${room > 0 ? `${"\n".repeat(room)}\x1b[${room}A` : ""}\r\x1b7`;
        const upFromBottom = lines.length - 1 - cursorRow;
        const moveUp = upFromBottom > 0 ? `\x1b[${upFromBottom}A` : "";

        stdout.write(`${syncStart}${toFrameTop()}${anchor}${lines.join("\n")}${moveUp}${cursorMove}${syncEnd}`);
        drawnFrame = true;
      }
      onScreen = addressable ? { lines, width, height } : undefined;
      prevBelow = showMenu || state.statusNotice !== undefined;
      prevClipped = input.clipped;
      prevRowCount = input.rows.length;
      prevStatusNotice = state.statusNotice;
    },

    invalidateFooter(): void {
      footerDirty = true;
    },

    invalidateChrome(): void {
      cachedWidth = 0;
      footerDirty = true;
      // The chrome changed: skip the input-line-only repaint.
      prevClipped = true;
      onScreen = undefined;
    },

    resetFrame(): void {
      drawnFrame = false;
      onScreen = undefined;
    },
  };
}
