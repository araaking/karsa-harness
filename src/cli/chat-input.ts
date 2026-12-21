// Raw-mode interactive chat composer (inspired by Antigravity CLI, Claude Code & Codex):
// edge-to-edge top/bottom hairline rules, optional right-aligned meta bar above the top rule,
// dim placeholder, horizontal scrolling for long lines, Shift+Tab permission cycling,
// split left/right status footer, live highlighted `/` command dropdown, Ctrl+V image paste,
// and resize redraws. Collapses to a single clean `❯ <text>` line in scrollback on Enter.

import type { InStream } from "./deps";
import {
  getColumns,
  hairline,
  highlightRow,
  rightAlignRow,
  splitRow,
  subscribeResize,
  truncateVisible,
  visibleLength,
  windowLine,
  type TtyOutStream,
} from "./tui";

export interface SlashMenuItem {
  name: string;
  label: string;
  description?: string;
  /** Text inserted into the buffer when selected with Tab (or Enter for argument-taking commands). */
  insertText: string;
  /** If true, pressing Enter fills `insertText` for arguments instead of submitting immediately. */
  needsArgs?: boolean;
}

export interface ChatInputOptions {
  stdin: InStream;
  stdout: TtyOutStream;
  prompt: string;
  color: boolean;
  history: string[];
  /** Subtle hint shown inside the empty input line. */
  placeholder?: string;
  /** Optional subtle right-aligned line shown directly above the top hairline rule. */
  getMetaRight?: () => string;
  /** Left side of the split footer below the bottom rule. */
  getFooterLeft?: () => string;
  /** Right side of the split footer below the bottom rule (flush right). */
  getFooterRight?: () => string;
  /** Legacy single-string footer fallback when split getters are not provided. */
  getFooter?: () => string;
  /** Called on Shift+Tab to cycle permission mode; returns the new mode label for a brief notice. */
  onCyclePermissionMode?: () => string;
  getSlashItems: (line: string) => SlashMenuItem[];
  onInterrupt: () => void;
  /** Optional handler for Ctrl+V clipboard image paste; returns the saved path or an error. */
  onPasteImage?: () => Promise<{ path: string } | { error: string }>;
}

interface RawInStream extends InStream {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

const MAX_MENU_ROWS = 8;
const MAX_HISTORY = 50;

type ChatKey =
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "tab" }
  | { type: "shift_tab" }
  | { type: "enter" }
  | { type: "esc" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "ctrl_c" }
  | { type: "ctrl_d" }
  | { type: "ctrl_u" }
  | { type: "ctrl_v" }
  | { type: "ctrl_w" }
  | { type: "char"; ch: string };

export function parseChatKeyChunk(chunk: string): ChatKey[] {
  const out: ChatKey[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (ch === "\x1b") {
      const next = chunk[i + 1];
      const third = chunk[i + 2];
      if ((next === "[" || next === "O") && (third === "A" || third === "B" || third === "C" || third === "D")) {
        const map = { A: "up", B: "down", C: "right", D: "left" } as const;
        out.push({ type: map[third] });
        i += 2;
        continue;
      }
      if (next === "[" && third === "Z") {
        out.push({ type: "shift_tab" });
        i += 2;
        continue;
      }
      if (next === "[" && third === "H") {
        out.push({ type: "home" });
        i += 2;
        continue;
      }
      if (next === "[" && third === "F") {
        out.push({ type: "end" });
        i += 2;
        continue;
      }
      if (next === "[" && third === "3" && chunk[i + 3] === "~") {
        out.push({ type: "delete" });
        i += 3;
        continue;
      }
      if (next === "[") {
        let j = i + 2;
        while (j < chunk.length && !/[A-Za-z~]/.test(chunk[j]!)) j++;
        i = j;
        continue;
      }
      out.push({ type: "esc" });
      continue;
    }
    if (ch === "\x03") out.push({ type: "ctrl_c" });
    else if (ch === "\x04") out.push({ type: "ctrl_d" });
    else if (ch === "\x01") out.push({ type: "home" });
    else if (ch === "\x05") out.push({ type: "end" });
    else if (ch === "\x15") out.push({ type: "ctrl_u" });
    else if (ch === "\x16") out.push({ type: "ctrl_v" });
    else if (ch === "\x17") out.push({ type: "ctrl_w" });
    else if (ch === "\t") out.push({ type: "tab" });
    else if (ch === "\r" || ch === "\n") out.push({ type: "enter" });
    else if (ch === "\x7f" || ch === "\b") out.push({ type: "backspace" });
    else if (ch >= " " && !(ch >= "\x7f" && ch <= "\x9f")) out.push({ type: "char", ch });
  }
  return out;
}

/**
 * Reads one line inside a full-width framed composer on a raw-mode TTY.
 * Resolves to the entered line, or `undefined` on EOF / Ctrl+C on an empty prompt.
 */
export function readChatLine(opts: ChatInputOptions): Promise<string | undefined> {
  const { stdin, stdout, prompt, color, history, getSlashItems, onInterrupt } = opts;
  const rawIn = stdin as RawInStream;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const cyan = (s: string) => (color ? `\x1b[36m${s}\x1b[0m` : s);
  const promptWidth = visibleLength(prompt);
  const placeholder = opts.placeholder ?? "Ask anything, or type / for commands…";

  let buf = "";
  let cursor = 0;
  let menuDismissed = false;
  let menuIndex = 0;
  let histIdx = history.length;
  let savedDraft = "";
  let drawnFrame = false;
  let cursorRowFromTop = 0;
  let prevBelow = false;
  let prevClipped = false;
  let prevStatusNotice: { text: string; tone: "cyan" | "amber" } | undefined;
  let cachedWidth = 0;
  let cachedRule = "";
  let cachedMetaLine: string | undefined;
  let cachedFooterRow = "";
  let footerDirty = true;
  let statusNotice: { text: string; tone: "cyan" | "amber" } | undefined;
  let pasting = false;
  const syncStart = color ? "\x1b[?2026h" : "";
  const syncEnd = color ? "\x1b[?2026l" : "";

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

  const currentItems = (): SlashMenuItem[] => {
    if (menuDismissed || !buf.startsWith("/")) return [];
    return getSlashItems(buf);
  };

  const render = (): void => {
    const width = getColumns(stdout);
    const items = currentItems();
    if (items.length === 0) menuIndex = 0;
    else if (menuIndex >= items.length) menuIndex = items.length - 1;

    const showMenu = items.length > 0;
    const inputMax = Math.max(8, width - promptWidth);
    let lineContent: string;
    let cursorOffset = 0;
    let clipped = false;
    if (buf === "") {
      lineContent = dim(truncateVisible(placeholder, inputMax));
      cursorOffset = 0;
      clipped = visibleLength(placeholder) > inputMax;
    } else {
      const win = windowLine(buf, cursor, inputMax);
      lineContent = win.visible;
      cursorOffset = win.cursorCol;
      clipped = win.clippedLeft || win.clippedRight;
    }

    const cursorMove = `\r${promptWidth + cursorOffset > 0 ? `\x1b[${promptWidth + cursorOffset}C` : ""}`;

    // Fast path: repaint ONLY the input line when typing unclipped plain text with no dropdown,
    // notice transition, footer change, or terminal resize (cuts ~10x bytes and eliminates `\x1b[J` flicker).
    if (
      drawnFrame &&
      !showMenu &&
      !prevBelow &&
      !prevClipped &&
      !clipped &&
      !footerDirty &&
      statusNotice === prevStatusNotice &&
      statusNotice === undefined &&
      width === cachedWidth
    ) {
      stdout.write(`${syncStart}\r\x1b[K${prompt}${lineContent}${cursorMove}${syncEnd}`);
      return;
    }

    computeChrome(width);
    const metaLine = cachedMetaLine;
    const rule = cachedRule;

    const below: string[] = [];
    if (showMenu) {
      const start =
        items.length <= MAX_MENU_ROWS
          ? 0
          : Math.max(0, Math.min(menuIndex - Math.floor(MAX_MENU_ROWS / 2), items.length - MAX_MENU_ROWS));
      const end = Math.min(items.length, start + MAX_MENU_ROWS);
      const labelCol = Math.min(
        30,
        Math.max(...items.slice(start, end).map((it) => visibleLength(it.label)), 10),
      );
      for (let i = start; i < end; i++) {
        const item = items[i]!;
        const active = i === menuIndex;
        const pad = " ".repeat(Math.max(0, labelCol - visibleLength(item.label)));
        const rawDesc = item.description ?? "";
        const descBudget = Math.max(0, width - 4 - labelCol - 2);
        const descPlain = rawDesc && descBudget >= 8 ? truncateVisible(rawDesc, descBudget) : "";
        if (active) {
          const row = `❯ ${item.label}${pad}${descPlain ? `  ${descPlain}` : ""}`;
          below.push(highlightRow(row, width, color, "blue"));
        } else {
          const row = `  ${item.label}${pad}${descPlain ? `  ${dim(descPlain)}` : ""}`;
          below.push(truncateVisible(row, width));
        }
      }
      if (items.length > MAX_MENU_ROWS) {
        below.push(
          splitRow(
            dim("  ↑/↓ move · Tab fill · Enter run · Esc hide"),
            dim(`${menuIndex + 1}/${items.length}`),
            width,
          ),
        );
      } else {
        below.push(dim(truncateVisible("  ↑/↓ move · Tab fill · Enter run · Esc hide", width)));
      }
    } else if (statusNotice) {
      const rightRaw = opts.getFooterRight?.() ?? "";
      const dot = statusNotice.tone === "amber" ? (color ? `\x1b[33m●\x1b[0m` : "●") : cyan("●");
      const left = `${dot} ${statusNotice.tone === "amber" ? statusNotice.text : dim(statusNotice.text)}`;
      below.push(splitRow(left, rightRaw, width));
    } else if (cachedFooterRow !== "") {
      below.push(cachedFooterRow);
    }

    const lines: string[] = [];
    if (metaLine !== undefined) lines.push(metaLine);
    lines.push(rule);
    lines.push(`${prompt}${lineContent}`);
    lines.push(rule);
    for (const row of below) lines.push(row);

    const inputRow = metaLine !== undefined ? 2 : 1;
    const clearPrefix = drawnFrame
      ? cursorRowFromTop > 0
        ? `\x1b[${cursorRowFromTop}A\r\x1b[J`
        : "\r\x1b[J"
      : "\r\x1b[J";

    const upFromBottom = lines.length - 1 - inputRow;
    const moveUp = upFromBottom > 0 ? `\x1b[${upFromBottom}A` : "";

    stdout.write(`${syncStart}${clearPrefix}${lines.join("\n")}${moveUp}${cursorMove}${syncEnd}`);
    drawnFrame = true;
    cursorRowFromTop = inputRow;
    prevBelow = showMenu || statusNotice !== undefined;
    prevClipped = clipped;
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
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore already-closed stream teardown errors.
      }
      rawIn.pause?.();
      // Collapse the composer box back into one clean transcript line in scrollback.
      const clearPrefix = drawnFrame
        ? cursorRowFromTop > 0
          ? `\x1b[${cursorRowFromTop}A\r\x1b[J`
          : "\r\x1b[J"
        : "\r\x1b[J";
      stdout.write(`${syncStart}${clearPrefix}${finalText !== undefined ? `${prompt}${finalText}` : ""}\n${syncEnd}`);
      drawnFrame = false;
      cursorRowFromTop = 0;
    };

    const submit = (value: string) => {
      const trimmed = value.trim();
      if (trimmed !== "" && history[history.length - 1] !== trimmed) {
        history.push(trimmed);
        if (history.length > MAX_HISTORY) history.shift();
      }
      cleanup(value);
      resolve(value);
    };

    const onEnd = () => {
      if (buf !== "") submit(buf);
      else {
        cleanup();
        resolve(undefined);
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (done) return;
      const tokens = parseChatKeyChunk(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      let dirty = false;

      for (const tok of tokens) {
        const items = currentItems();
        switch (tok.type) {
          case "ctrl_c":
            if (buf !== "") {
              buf = "";
              cursor = 0;
              menuDismissed = false;
              menuIndex = 0;
              statusNotice = undefined;
              dirty = true;
            } else {
              cleanup();
              onInterrupt();
              resolve(undefined);
              return;
            }
            break;
          case "ctrl_d":
            if (buf === "") {
              cleanup();
              resolve(undefined);
              return;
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
            } else if (history.length > 0 && histIdx > 0) {
              if (histIdx === history.length) savedDraft = buf;
              histIdx--;
              buf = history[histIdx]!;
              cursor = buf.length;
              menuDismissed = true;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          case "down":
            if (items.length > 0) {
              menuIndex = (menuIndex + 1) % items.length;
              dirty = true;
            } else if (histIdx < history.length) {
              histIdx++;
              buf = histIdx === history.length ? savedDraft : history[histIdx]!;
              cursor = buf.length;
              menuDismissed = true;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          case "left":
            if (cursor > 0) {
              cursor--;
              dirty = true;
            }
            break;
          case "right":
            if (cursor < buf.length) {
              cursor++;
              dirty = true;
            }
            break;
          case "home":
            if (cursor !== 0) {
              cursor = 0;
              dirty = true;
            }
            break;
          case "end":
            if (cursor !== buf.length) {
              cursor = buf.length;
              dirty = true;
            }
            break;
          case "tab":
            if (items.length > 0) {
              const hit = items[menuIndex]!;
              buf = hit.insertText;
              cursor = buf.length;
              menuIndex = 0;
              menuDismissed = false;
              dirty = true;
            }
            break;
          case "enter": {
            if (items.length > 0) {
              const hit = items[menuIndex]!;
              if (hit.needsArgs) {
                buf = hit.insertText;
                cursor = buf.length;
                menuDismissed = true;
                dirty = true;
                break;
              }
              submit(hit.insertText.trimEnd());
              return;
            }
            submit(buf);
            return;
          }
          case "backspace":
            if (cursor > 0) {
              buf = buf.slice(0, cursor - 1) + buf.slice(cursor);
              cursor--;
              menuDismissed = false;
              menuIndex = 0;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          case "delete":
            if (cursor < buf.length) {
              buf = buf.slice(0, cursor) + buf.slice(cursor + 1);
              menuDismissed = false;
              menuIndex = 0;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          case "ctrl_u":
            if (cursor > 0) {
              buf = buf.slice(cursor);
              cursor = 0;
              menuDismissed = false;
              menuIndex = 0;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          case "ctrl_v":
            if (opts.onPasteImage && !pasting) {
              pasting = true;
              statusNotice = { text: "Reading image from clipboard…", tone: "cyan" };
              render();
              void opts.onPasteImage().then((res) => {
                pasting = false;
                if (done) return;
                if ("path" in res) {
                  const quoted = /\s/.test(res.path) ? `"${res.path}"` : res.path;
                  const insert = `image:${quoted} `;
                  buf = buf.slice(0, cursor) + insert + buf.slice(cursor);
                  cursor += insert.length;
                  statusNotice = { text: `Attached clipboard image (${res.path})`, tone: "cyan" };
                } else {
                  statusNotice = { text: res.error, tone: "amber" };
                }
                render();
              });
            }
            break;
          case "ctrl_w": {
            if (cursor > 0) {
              let start = cursor;
              while (start > 0 && /\s/.test(buf[start - 1]!)) start--;
              while (start > 0 && !/\s/.test(buf[start - 1]!)) start--;
              buf = buf.slice(0, start) + buf.slice(cursor);
              cursor = start;
              menuDismissed = false;
              menuIndex = 0;
              statusNotice = undefined;
              dirty = true;
            }
            break;
          }
          case "char":
            buf = buf.slice(0, cursor) + tok.ch + buf.slice(cursor);
            cursor += tok.ch.length;
            menuDismissed = false;
            menuIndex = 0;
            statusNotice = undefined;
            dirty = true;
            break;
        }
      }
      if (dirty && !done) render();
    };

    try {
      rawIn.setRawMode?.(true);
    } catch {
      resolve(undefined);
      return;
    }
    rawIn.resume?.();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    offResize = subscribeResize(stdout, () => {
      if (!done) render();
    });
    render();
  });
}
