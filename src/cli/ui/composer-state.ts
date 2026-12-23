// Mutable composer buffer, slash-menu, history, and key-handling state.

import { lineEnd, lineStart, nextBoundary, nextWord, previousBoundary, previousWord } from "./composer-text";
import type { PasteStore } from "./composer-pastes";
import type { ChatInputOptions, SlashMenuItem } from "./composer-types";
import type { Key } from "./keys";

export interface ComposerNotice {
  text: string;
  tone: "cyan" | "amber";
}

export interface ComposerKeyActions {
  submit(display: string): void;
  finish(value: string | undefined): void;
  interrupt(): void;
  readClipboard(): void;
  invalidateFooter(): void;
}

export interface ComposerState {
  buf: string;
  cursor: number;
  menuDismissed: boolean;
  menuIndex: number;
  statusNotice: ComposerNotice | undefined;
  readingClipboard: boolean;
  /** Submitted before the session was ready; Ctrl+C or an edit takes it back. */
  held: boolean;
  dirty: boolean;
  currentItems(): SlashMenuItem[];
  moveTo(at: number): void;
  replace(from: number, to: number, insert?: string): void;
  recall(index: number): void;
  moveRow(step: -1 | 1): boolean;
  applyKey(key: Key, actions: ComposerKeyActions): boolean;
}

export function createComposerState(
  opts: Pick<ChatInputOptions, "history" | "getSlashItems" | "initial" | "onCyclePermissionMode" | "gate">,
  pastes: PasteStore,
): ComposerState {
  const { history, getSlashItems } = opts;
  let menuItems: SlashMenuItem[] = [];
  let menuFor: string | undefined;
  let histIdx = history.length;
  let savedDraft = "";

  const state: ComposerState = {
    buf: "",
    cursor: 0,
    menuDismissed: false,
    menuIndex: 0,
    statusNotice: undefined,
    readingClipboard: false,
    held: false,
    dirty: false,

    currentItems(): SlashMenuItem[] {
      if (state.menuDismissed || !state.buf.startsWith("/") || state.buf.includes("\n")) return [];
      if (menuFor !== state.buf) {
        menuFor = state.buf;
        menuItems = getSlashItems(state.buf);
        const typed = state.buf.trimEnd().toLowerCase();
        state.menuIndex = Math.max(0, menuItems.findIndex((it) => `/${it.name}` === typed));
      }
      return menuItems;
    },

    moveTo(at: number): void {
      if (at === state.cursor) return;
      state.cursor = at;
      state.dirty = true;
    },

    replace(from: number, to: number, insert = ""): void {
      if (from === to && insert === "") return;
      state.buf = state.buf.slice(0, from) + insert + state.buf.slice(to);
      state.cursor = from + insert.length;
      state.menuDismissed = false;
      state.statusNotice = undefined;
      state.held = false;
      state.dirty = true;
    },

    recall(index: number): void {
      if (histIdx === history.length) savedDraft = state.buf;
      histIdx = index;
      state.buf = index === history.length ? savedDraft : history[index]!;
      state.cursor = state.buf.length;
      state.menuDismissed = true;
      state.statusNotice = undefined;
      state.held = false;
      state.dirty = true;
    },

    moveRow(step: -1 | 1): boolean {
      const start = lineStart(state.buf, state.cursor);
      const end = lineEnd(state.buf, state.cursor);
      if (step < 0 ? start === 0 : end === state.buf.length) return false;
      const targetStart = step < 0 ? lineStart(state.buf, start - 1) : end + 1;
      const targetEnd = lineEnd(state.buf, targetStart);
      let at = Math.min(targetStart + (state.cursor - start), targetEnd);
      // Never stop inside a grapheme cluster.
      const back = at > targetStart ? previousBoundary(state.buf, at) : at;
      if (at < targetEnd && at > targetStart && nextBoundary(state.buf, back) !== at) at = back;
      state.moveTo(at);
      return true;
    },

    applyKey(key: Key, actions: ComposerKeyActions): boolean {
      const items = state.currentItems();
      switch (key.type) {
        case "ctrl_c":
          if (state.held) {
            state.held = false;
            state.statusNotice = undefined;
            state.dirty = true;
            break;
          }
          if (state.buf === "") {
            actions.interrupt();
            return true;
          }
          state.replace(0, state.buf.length);
          break;
        case "ctrl_d":
          if (state.buf === "") {
            actions.finish(undefined);
            return true;
          }
          break;
        case "esc":
          if (items.length > 0) {
            state.menuDismissed = true;
            state.dirty = true;
          } else if (state.statusNotice) {
            state.statusNotice = undefined;
            state.dirty = true;
          }
          break;
        case "shift_tab":
          if (opts.onCyclePermissionMode) {
            const next = opts.onCyclePermissionMode();
            actions.invalidateFooter();
            state.statusNotice = { text: `Permission mode: ${next}`, tone: next === "auto" ? "amber" : "cyan" };
            state.dirty = true;
          }
          break;
        case "up":
          if (items.length > 0) {
            state.menuIndex = (state.menuIndex - 1 + items.length) % items.length;
            state.dirty = true;
          } else if (!state.moveRow(-1) && histIdx > 0) {
            state.recall(histIdx - 1);
          }
          break;
        case "down":
          if (items.length > 0) {
            state.menuIndex = (state.menuIndex + 1) % items.length;
            state.dirty = true;
          } else if (!state.moveRow(1) && histIdx < history.length) {
            state.recall(histIdx + 1);
          }
          break;
        case "left":
          if (state.cursor > 0) state.moveTo(previousBoundary(state.buf, state.cursor));
          break;
        case "right":
          if (state.cursor < state.buf.length) state.moveTo(nextBoundary(state.buf, state.cursor));
          break;
        case "word_left":
          state.moveTo(previousWord(state.buf, state.cursor));
          break;
        case "word_right":
          state.moveTo(nextWord(state.buf, state.cursor));
          break;
        case "home":
          state.moveTo(lineStart(state.buf, state.cursor));
          break;
        case "end":
          state.moveTo(lineEnd(state.buf, state.cursor));
          break;
        case "backspace":
          if (state.cursor > 0) state.replace(previousBoundary(state.buf, state.cursor), state.cursor);
          break;
        case "delete":
          if (state.cursor < state.buf.length) state.replace(state.cursor, nextBoundary(state.buf, state.cursor));
          break;
        case "ctrl_w":
        case "delete_word_left":
          state.replace(previousWord(state.buf, state.cursor), state.cursor);
          break;
        case "delete_word_right":
          state.replace(state.cursor, nextWord(state.buf, state.cursor));
          break;
        case "ctrl_u": {
          const start = lineStart(state.buf, state.cursor);
          state.replace(start < state.cursor ? start : Math.max(0, state.cursor - 1), state.cursor);
          break;
        }
        case "tab": {
          const hit = items[state.menuIndex];
          if (hit) state.replace(0, state.buf.length, hit.insertText);
          break;
        }
        case "enter": {
          const hit = items[state.menuIndex];
          if (hit?.needsArgs) {
            state.replace(0, state.buf.length, hit.insertText);
            state.menuDismissed = true;
            break;
          }
          const line = hit ? hit.insertText.trimEnd() : state.buf;
          const { gate } = opts;
          if (gate && !gate.ready() && !gate.passes(line)) {
            if (line.trim() === "") break;
            if (hit) state.replace(0, state.buf.length, line);
            state.menuDismissed = true;
            state.held = true;
            state.statusNotice = { text: gate.waiting, tone: "cyan" };
            state.dirty = true;
            break;
          }
          actions.submit(line);
          return true;
        }
        case "newline":
          state.replace(state.cursor, state.cursor, "\n");
          break;
        case "ctrl_v":
          actions.readClipboard();
          break;
        case "text":
          state.replace(state.cursor, state.cursor, key.text);
          break;
        case "paste":
          state.replace(state.cursor, state.cursor, pastes.add(key.text));
          break;
      }
      return false;
    },
  };

  if (opts.initial) {
    state.buf = pastes.add(opts.initial);
    state.cursor = state.buf.length;
    state.menuDismissed = true;
  }

  return state;
}
