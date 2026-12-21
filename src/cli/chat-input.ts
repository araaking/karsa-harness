// Raw-mode interactive chat composer (inspired by Agy / Claude Code):
// top/bottom hairline rules, dim placeholder, Shift+Tab permission cycling, live `/` command
// dropdown below the bottom rule, compact footer bar, and Ctrl+V clipboard image paste.
// Collapses to a single clean `❯ <text>` line in scrollback on Enter.

import type { InStream, OutStream } from "./deps";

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
  stdout: OutStream & { columns?: number };
  prompt: string;
  color: boolean;
  history: string[];
  /** Subtle hint shown inside the empty input line. */
  placeholder?: string;
  /** Compact status line shown below the bottom rule when no dropdown or notice is visible. */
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
    else if (ch >= " ") out.push({ type: "char", ch });
  }
  return out;
}

/**
 * Reads one line inside a framed Agy-style composer on a raw-mode TTY.
 * Resolves to the entered line, or `undefined` on EOF / Ctrl+C on an empty prompt.
 */
export function readChatLine(opts: ChatInputOptions): Promise<string | undefined> {
  const { stdin, stdout, prompt, color, history, getSlashItems, onInterrupt } = opts;
  const rawIn = stdin as RawInStream;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const cyan = (s: string) => (color ? `\x1b[36m${s}\x1b[0m` : s);
  const boldCyan = (s: string) => (color ? `\x1b[1;36m${s}\x1b[0m` : s);
  const placeholder = opts.placeholder ?? "Ask anything, or type / for commands…";

  let buf = "";
  let cursor = 0;
  let menuDismissed = false;
  let menuIndex = 0;
  let histIdx = history.length;
  let savedDraft = "";
  let drawnFrame = false;
  let statusNotice: string | undefined;
  let pasting = false;

  const ruleWidth = (): number => {
    const cols = typeof stdout.columns === "number" && Number.isFinite(stdout.columns) ? stdout.columns : 76;
    return Math.max(40, Math.min(cols, 120));
  };

  const currentItems = (): SlashMenuItem[] => {
    if (menuDismissed || !buf.startsWith("/")) return [];
    return getSlashItems(buf);
  };

  const render = (): void => {
    const items = currentItems();
    if (items.length === 0) menuIndex = 0;
    else if (menuIndex >= items.length) menuIndex = items.length - 1;

    const rule = dim("─".repeat(ruleWidth()));
    const lineContent = buf === "" ? dim(placeholder) : buf;

    const below: string[] = [];
    if (items.length > 0) {
      const start =
        items.length <= MAX_MENU_ROWS
          ? 0
          : Math.max(0, Math.min(menuIndex - Math.floor(MAX_MENU_ROWS / 2), items.length - MAX_MENU_ROWS));
      const end = Math.min(items.length, start + MAX_MENU_ROWS);
      for (let i = start; i < end; i++) {
        const item = items[i]!;
        const active = i === menuIndex;
        const marker = active ? cyan("❯") : " ";
        const label = active ? boldCyan(item.label) : item.label;
        const rawDesc = item.description ?? "";
        const desc = rawDesc.length > 44 ? `${rawDesc.slice(0, 41)}...` : rawDesc;
        const hint = desc ? `  ${dim(desc)}` : "";
        below.push(`  ${marker} ${label}${hint}`);
      }
      if (items.length > MAX_MENU_ROWS) {
        below.push(dim(`    ${menuIndex + 1}/${items.length} · ↑/↓ move · Tab fill · Enter run · Esc hide`));
      }
    } else if (statusNotice) {
      below.push(`  ${dim(statusNotice)}`);
    } else if (opts.getFooter) {
      const footer = opts.getFooter();
      if (footer !== "") below.push(`  ${footer}`);
    }

    // Move back to top rule before redrawing the entire framed composer cleanly.
    let frame = drawnFrame ? "\x1b[1A\r\x1b[J" : "\r\x1b[J";
    frame += `${rule}\n`;
    frame += `${prompt}${lineContent}\n`;
    frame += rule;
    if (below.length > 0) {
      frame += `\n${below.join("\n")}`;
    }
    // Move up from the bottom line back to the input line, then place cursor cleanly.
    const upLines = 1 + below.length;
    frame += `\x1b[${upLines}A\r${prompt}${buf.slice(0, cursor)}`;
    drawnFrame = true;
    stdout.write(frame);
  };

  return new Promise<string | undefined>((resolve) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;

    const cleanup = (finalText?: string) => {
      if (done) return;
      done = true;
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
      const clearPrefix = drawnFrame ? "\x1b[1A\r\x1b[J" : "\r\x1b[J";
      stdout.write(`${clearPrefix}${finalText !== undefined ? `${prompt}${finalText}` : ""}\n`);
      drawnFrame = false;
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
            }
            break;
          case "shift_tab":
            if (opts.onCyclePermissionMode) {
              const next = opts.onCyclePermissionMode();
              statusNotice = `Permission mode: ${next}`;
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
              statusNotice = "Reading image from clipboard...";
              render();
              void opts.onPasteImage().then((res) => {
                pasting = false;
                if (done) return;
                if ("path" in res) {
                  const quoted = /\s/.test(res.path) ? `"${res.path}"` : res.path;
                  const insert = `image:${quoted} `;
                  buf = buf.slice(0, cursor) + insert + buf.slice(cursor);
                  cursor += insert.length;
                  statusNotice = `Attached clipboard image (${res.path})`;
                } else {
                  statusNotice = res.error;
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
    render();
  });
}
