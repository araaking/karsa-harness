// Raw-mode interactive chat composer (inspired by Antigravity CLI, Claude Code & Codex):
// edge-to-edge top/bottom hairline rules, optional right-aligned meta bar above the top rule,
// dim placeholder, multi-line editing with horizontal scrolling per row, Shift+Tab permission
// cycling, split left/right status footer, live highlighted `/` command dropdown, bracketed paste,
// Ctrl+V image paste, and resize redraws. Collapses to a clean `❯ <text>` in scrollback on Enter.

import { errorMessage } from "../../shared/errors";
import { stripTerminalControls } from "../../shared/terminal-text";
import { inputRows, menuRows } from "./composer-frame";
import { createPasteStore } from "./composer-pastes";
import { lineEnd, lineStart, nextBoundary, nextWord, previousBoundary, previousWord } from "./composer-text";
import type { ChatInputOptions, SlashMenuItem } from "./composer-types";
import type { InStream } from "../deps";
import { createKeyReader, type Key } from "./keys";
import { hasEnded, type RawInStream } from "./prompt-base";
import { disableMode, enableMode } from "./terminal-state";
import {
  getColumns,
  hairline,
  rightAlignRow,
  splitRow,
  subscribeResize,
  truncateVisible,
  visibleLength,
} from "./tui";

export type { ChatInputOptions, ComposerScreen, SlashMenuItem } from "./composer-types";

const MAX_HISTORY = 50;
/** Keys typed after the Enter that submitted, for the next composer on the same input. */
const typedAhead = new WeakMap<InStream, Key[]>();

/**
 * Reads one message inside a full-width framed composer on a raw-mode TTY. Resolves to the text,
 * or `undefined` on end of input, abort, Ctrl+D or Ctrl+C on an empty prompt.
 */
export function readChatLine(opts: ChatInputOptions): Promise<string | undefined> {
  const { stdin, stdout, prompt, color, history, getSlashItems, onInterrupt, signal, screen } = opts;
  if (signal?.aborted || hasEnded(stdin)) return Promise.resolve(undefined);
  const rawIn = stdin as RawInStream;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const cyan = (s: string) => (color ? `\x1b[36m${s}\x1b[0m` : s);
  const promptWidth = visibleLength(prompt);
  const indent = " ".repeat(promptWidth);
  const placeholder = opts.placeholder ?? "Ask anything, or type / for commands…";

  let buf = "";
  let cursor = 0;
  const pastes = createPasteStore();
  let menuDismissed = false;
  let menuIndex = 0;
  let menuItems: SlashMenuItem[] = [];
  let menuFor: string | undefined;
  let histIdx = history.length;
  let savedDraft = "";
  let drawnFrame = false;
  let prevBelow = false;
  let prevClipped = false;
  let prevRowCount = 1;
  let prevStatusNotice: { text: string; tone: "cyan" | "amber" } | undefined;
  let cachedWidth = 0;
  let cachedRule = "";
  let cachedMetaLine: string | undefined;
  let cachedFooterRow = "";
  let footerDirty = true;
  let statusNotice: { text: string; tone: "cyan" | "amber" } | undefined;
  let readingClipboard = false;
  /** Submitted before the session was ready; Ctrl+C or an edit takes it back. */
  let held = false;
  if (opts.initial) {
    buf = pastes.add(opts.initial);
    cursor = buf.length;
    menuDismissed = true;
  }
  const syncStart = color ? "\x1b[?2026h" : "";
  const syncEnd = color ? "\x1b[?2026l" : "";
  // The cursor position saved at the top of the frame; redraws clear from there.
  const toFrameTop = () => (drawnFrame ? "\x1b8\r\x1b[J" : "\r\x1b[J");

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

  /** Slash items, computed once per buffer value; an exact command name starts highlighted. */
  const currentItems = (): SlashMenuItem[] => {
    if (menuDismissed || !buf.startsWith("/") || buf.includes("\n")) return [];
    if (menuFor !== buf) {
      menuFor = buf;
      menuItems = getSlashItems(buf);
      const typed = buf.trimEnd().toLowerCase();
      menuIndex = Math.max(0, menuItems.findIndex((it) => `/${it.name}` === typed));
    }
    return menuItems;
  };

  const render = (): void => {
    const width = getColumns(stdout);
    const items = currentItems();
    const showMenu = items.length > 0;
    const input = inputRows({ buf, cursor, prompt, placeholder, pastes, dim }, width);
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
      statusNotice === prevStatusNotice &&
      statusNotice === undefined &&
      width === cachedWidth
    ) {
      stdout.write(`${syncStart}\r\x1b[K${input.rows[0]}${cursorMove}${syncEnd}`);
      return;
    }

    computeChrome(width);
    let below: string[] = [];
    if (showMenu) {
      below = menuRows(items, menuIndex, width, color);
    } else if (statusNotice) {
      const rightRaw = opts.getFooterRight?.() ?? "";
      const dot = statusNotice.tone === "amber" ? (color ? `\x1b[33m●\x1b[0m` : "●") : cyan("●");
      const text = stripTerminalControls(statusNotice.text);
      const left = `${dot} ${statusNotice.tone === "amber" ? text : dim(text)}`;
      below = [splitRow(left, rightRaw, width)];
    } else if (cachedFooterRow !== "") {
      below = [cachedFooterRow];
    }

    const lines: string[] = [];
    if (cachedMetaLine !== undefined) lines.push(cachedMetaLine);
    lines.push(cachedRule);
    const cursorRow = lines.length + input.cursorRow;
    lines.push(...input.rows, cachedRule, ...below);

    // Scroll first, then save the top of the frame, so drawing it cannot move the saved position.
    const room = lines.length - 1;
    const anchor = `${room > 0 ? `${"\n".repeat(room)}\x1b[${room}A` : ""}\r\x1b7`;
    const upFromBottom = lines.length - 1 - cursorRow;
    const moveUp = upFromBottom > 0 ? `\x1b[${upFromBottom}A` : "";

    stdout.write(`${syncStart}${toFrameTop()}${anchor}${lines.join("\n")}${moveUp}${cursorMove}${syncEnd}`);
    drawnFrame = true;
    prevBelow = showMenu || statusNotice !== undefined;
    prevClipped = input.clipped;
    prevRowCount = input.rows.length;
    prevStatusNotice = statusNotice;
  };

  return new Promise<string | undefined>((resolve) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;
    let offResize: (() => void) | undefined;

    const cleanup = (finalText?: string) => {
      if (done) return;
      done = true;
      offResize?.();
      reader.dispose();
      if (screen) {
        delete screen.print;
        delete screen.refresh;
      }
      signal?.removeEventListener("abort", onEnd);
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore already-closed stream teardown errors.
      }
      rawIn.pause?.();
      // Collapse the composer box back into a clean transcript entry in scrollback.
      const final = finalText === undefined ? "" : `${prompt}${pastes.shown(finalText).replaceAll("\n", `\n${indent}`)}`;
      stdout.write(`${syncStart}${toFrameTop()}${final}\n${disableMode(stdout, "bracketedPaste")}${syncEnd}`);
      drawnFrame = false;
    };

    const finish = (value: string | undefined) => {
      cleanup();
      resolve(value);
    };

    const submit = (display: string) => {
      const value = pastes.expand(display);
      const trimmed = value.trim();
      if (trimmed !== "" && history[history.length - 1] !== trimmed) {
        history.push(trimmed);
        if (history.length > MAX_HISTORY) history.shift();
      }
      cleanup(display);
      resolve(value);
    };

    const onEnd = () => finish(undefined);

    let dirty = false;
    const moveTo = (at: number) => {
      if (at === cursor) return;
      cursor = at;
      dirty = true;
    };
    const replace = (from: number, to: number, insert = "") => {
      if (from === to && insert === "") return;
      buf = buf.slice(0, from) + insert + buf.slice(to);
      cursor = from + insert.length;
      menuDismissed = false;
      statusNotice = undefined;
      held = false;
      dirty = true;
    };
    const recall = (index: number) => {
      if (histIdx === history.length) savedDraft = buf;
      histIdx = index;
      buf = index === history.length ? savedDraft : history[index]!;
      cursor = buf.length;
      menuDismissed = true;
      statusNotice = undefined;
      held = false;
      dirty = true;
    };
    /** Moves one row up or down, keeping the column; false when there is no such row. */
    const moveRow = (step: -1 | 1): boolean => {
      const start = lineStart(buf, cursor);
      const end = lineEnd(buf, cursor);
      if (step < 0 ? start === 0 : end === buf.length) return false;
      const targetStart = step < 0 ? lineStart(buf, start - 1) : end + 1;
      const targetEnd = lineEnd(buf, targetStart);
      let at = Math.min(targetStart + (cursor - start), targetEnd);
      // Never stop inside a grapheme cluster.
      const back = at > targetStart ? previousBoundary(buf, at) : at;
      if (at < targetEnd && at > targetStart && nextBoundary(buf, back) !== at) at = back;
      moveTo(at);
      return true;
    };
    const readClipboard = () => {
      if (!opts.onPasteImage || readingClipboard) return;
      readingClipboard = true;
      statusNotice = { text: "Reading image from clipboard…", tone: "cyan" };
      render();
      void Promise.resolve()
        .then(opts.onPasteImage)
        .then((res) => {
          if (done) return;
          if ("path" in res) {
            const quoted = /\s/.test(res.path) ? `"${res.path}"` : res.path;
            // The chat looks for `image:` at the start of a word.
            const gap = cursor > 0 && !/\s/.test(buf[cursor - 1]!) ? " " : "";
            replace(cursor, cursor, `${gap}image:${quoted} `);
            statusNotice = { text: `Attached clipboard image (${res.path})`, tone: "cyan" };
          } else {
            statusNotice = { text: res.error, tone: "amber" };
          }
          render();
        })
        .catch((e) => {
          if (done) return;
          statusNotice = { text: `Could not read the clipboard: ${errorMessage(e)}`, tone: "amber" };
          render();
        })
        .finally(() => {
          readingClipboard = false;
        });
    };

    /** Applies one key; true when the composer closed. */
    const apply = (key: Key): boolean => {
      const items = currentItems();
      switch (key.type) {
        case "ctrl_c":
          if (held) {
            held = false;
            statusNotice = undefined;
            dirty = true;
            break;
          }
          if (buf === "") {
            cleanup();
            onInterrupt();
            resolve(undefined);
            return true;
          }
          replace(0, buf.length);
          break;
        case "ctrl_d":
          if (buf === "") {
            finish(undefined);
            return true;
          }
          break;
        case "esc":
          if (items.length > 0) {
            menuDismissed = true;
            dirty = true;
          } else if (statusNotice) {
            statusNotice = undefined;
            dirty = true;
          }
          break;
        case "shift_tab":
          if (opts.onCyclePermissionMode) {
            const next = opts.onCyclePermissionMode();
            footerDirty = true;
            statusNotice = { text: `Permission mode: ${next}`, tone: next === "auto" ? "amber" : "cyan" };
            dirty = true;
          }
          break;
        case "up":
          if (items.length > 0) {
            menuIndex = (menuIndex - 1 + items.length) % items.length;
            dirty = true;
          } else if (!moveRow(-1) && histIdx > 0) {
            recall(histIdx - 1);
          }
          break;
        case "down":
          if (items.length > 0) {
            menuIndex = (menuIndex + 1) % items.length;
            dirty = true;
          } else if (!moveRow(1) && histIdx < history.length) {
            recall(histIdx + 1);
          }
          break;
        case "left":
          if (cursor > 0) moveTo(previousBoundary(buf, cursor));
          break;
        case "right":
          if (cursor < buf.length) moveTo(nextBoundary(buf, cursor));
          break;
        case "word_left":
          moveTo(previousWord(buf, cursor));
          break;
        case "word_right":
          moveTo(nextWord(buf, cursor));
          break;
        case "home":
          moveTo(lineStart(buf, cursor));
          break;
        case "end":
          moveTo(lineEnd(buf, cursor));
          break;
        case "backspace":
          if (cursor > 0) replace(previousBoundary(buf, cursor), cursor);
          break;
        case "delete":
          if (cursor < buf.length) replace(cursor, nextBoundary(buf, cursor));
          break;
        case "ctrl_w":
        case "delete_word_left":
          replace(previousWord(buf, cursor), cursor);
          break;
        case "delete_word_right":
          replace(cursor, nextWord(buf, cursor));
          break;
        case "ctrl_u": {
          const start = lineStart(buf, cursor);
          replace(start < cursor ? start : Math.max(0, cursor - 1), cursor);
          break;
        }
        case "tab": {
          const hit = items[menuIndex];
          if (hit) replace(0, buf.length, hit.insertText);
          break;
        }
        case "enter": {
          const hit = items[menuIndex];
          if (hit?.needsArgs) {
            replace(0, buf.length, hit.insertText);
            menuDismissed = true;
            break;
          }
          const line = hit ? hit.insertText.trimEnd() : buf;
          const { gate } = opts;
          if (gate && !gate.ready() && !gate.passes(line)) {
            if (line.trim() === "") break;
            if (hit) replace(0, buf.length, line);
            menuDismissed = true;
            held = true;
            statusNotice = { text: gate.waiting, tone: "cyan" };
            dirty = true;
            break;
          }
          submit(line);
          return true;
        }
        case "newline":
          replace(cursor, cursor, "\n");
          break;
        case "ctrl_v":
          readClipboard();
          break;
        case "text":
          replace(cursor, cursor, key.text);
          break;
        case "paste":
          replace(cursor, cursor, pastes.add(key.text));
          break;
      }
      return false;
    };

    const onKeys = (keys: Key[]) => {
      dirty = false;
      for (const [i, key] of keys.entries()) {
        if (done) return;
        if (!apply(key)) continue;
        if (i + 1 < keys.length) typedAhead.set(stdin, keys.slice(i + 1));
        return;
      }
      if (dirty && !done) render();
    };

    const reader = createKeyReader(onKeys);
    const onData = (chunk: Buffer | string) => {
      if (!done) reader.push(chunk);
    };

    try {
      rawIn.setRawMode?.(true);
    } catch {
      resolve(undefined);
      return;
    }
    enableMode(stdout, "bracketedPaste");
    rawIn.resume?.();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    signal?.addEventListener("abort", onEnd, { once: true });
    offResize = subscribeResize(stdout, () => {
      if (!done) render();
    });
    if (screen) {
      screen.print = (line) => {
        stdout.write(`${syncStart}${toFrameTop()}${line}\n${syncEnd}`);
        drawnFrame = false;
        render();
      };
      screen.refresh = () => {
        cachedWidth = 0;
        footerDirty = true;
        // The chrome changed: skip the input-line-only repaint.
        prevClipped = true;
        render();
      };
    }
    render();
    void opts.gate?.whenReady.then(() => {
      if (!done && held) submit(buf);
    });
    const ahead = typedAhead.get(stdin);
    if (ahead) {
      typedAhead.delete(stdin);
      onKeys(ahead);
    }
  });
}
