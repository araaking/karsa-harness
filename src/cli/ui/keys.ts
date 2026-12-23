// The one raw-terminal key parser, shared by the chat composer and the pickers: keys, typed text,
// bracketed paste, and escape sequences that arrive split over several chunks.

import { StringDecoder } from "node:string_decoder";
import { stripTerminalControlsMultiline } from "../../shared/terminal-text";

export type KeyName =
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "word_left"
  | "word_right"
  | "tab"
  | "shift_tab"
  | "enter"
  | "newline"
  | "esc"
  | "backspace"
  | "delete"
  | "delete_word_left"
  | "delete_word_right"
  | "ctrl_c"
  | "ctrl_d"
  | "ctrl_f"
  | "ctrl_u"
  | "ctrl_v"
  | "ctrl_w";

export type Key = { type: KeyName } | { type: "text"; text: string } | { type: "paste"; text: string };

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
/** A lone ESC (or the start of a sequence) waits this long for the rest before it counts. */
const ESCAPE_WAIT_MS = 50;
/** A paste whose end marker never comes is handed over after this much silence. */
const PASTE_WAIT_MS = 1000;
const MAX_SEQUENCE = 32;

const CONTROL_KEYS: Readonly<Record<string, KeyName>> = {
  "\x01": "home",
  "\x03": "ctrl_c",
  "\x04": "ctrl_d",
  "\x05": "end",
  "\x06": "ctrl_f",
  "\b": "backspace",
  "\t": "tab",
  "\n": "newline",
  "\r": "enter",
  "\x15": "ctrl_u",
  "\x16": "ctrl_v",
  "\x17": "ctrl_w",
  "\x7f": "backspace",
};

const CURSOR_FINALS: Readonly<Record<string, KeyName>> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };

const META_KEYS: Readonly<Record<string, KeyName>> = {
  "\r": "newline",
  "\n": "newline",
  "\b": "delete_word_left",
  "\x7f": "delete_word_left",
  b: "word_left",
  f: "word_right",
  d: "delete_word_right",
};

function csiKey(params: string, final: string): KeyName | undefined {
  if (final === "Z") return "shift_tab";
  if (final === "u") return params === "13;2" || params === "13;3" ? "newline" : undefined;
  if (final === "~") {
    if (params === "3") return "delete";
    if (params === "3;3" || params === "3;5") return "delete_word_right";
    if (params === "1" || params === "7") return "home";
    if (params === "4" || params === "8") return "end";
    return undefined;
  }
  const key = CURSOR_FINALS[final];
  const wordwise = params === "1;3" || params === "1;5";
  if (wordwise && key === "left") return "word_left";
  if (wordwise && key === "right") return "word_right";
  return key;
}

/** Pasted text as typed text: one kind of newline, no other terminal controls. */
function cleanPaste(raw: string): string {
  return stripTerminalControlsMultiline(raw.replace(/\r\n?/g, "\n"));
}

/** Without bracketed paste, an enter followed by more printable text can only be a paste. */
function looksPasted(chunk: string): boolean {
  return /[\r\n]/.test(chunk) && /\n[^]*\S/.test(cleanPaste(chunk));
}

export interface KeyReader {
  push(data: Buffer | string): void;
  /** Drops any timer. A half-received sequence or paste is forgotten. */
  dispose(): void;
}

export function createKeyReader(onKeys: (keys: Key[]) => void): KeyReader {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let paste: { parts: string[]; tail: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** Collects paste content; returns what follows the end marker, or undefined while still inside. */
  const collect = (chunk: string, keys: Key[]): string | undefined => {
    const held = paste!;
    // The end marker may be split over chunks: search the last few characters again.
    const joined = held.tail + chunk;
    const at = joined.indexOf(PASTE_END);
    if (at < 0) {
      held.parts.push(chunk);
      held.tail = joined.slice(-(PASTE_END.length - 1));
      return undefined;
    }
    const all = held.parts.join("") + chunk;
    const end = all.length - joined.length + at;
    paste = undefined;
    keys.push({ type: "paste", text: cleanPaste(all.slice(0, end)) });
    return all.slice(end + PASTE_END.length);
  };

  const scan = (input: string, keys: Key[]): void => {
    let s = input;
    if (!s.includes(PASTE_START) && looksPasted(s)) {
      keys.push({ type: "paste", text: cleanPaste(s) });
      return;
    }
    let text = "";
    const flushText = (): void => {
      if (text !== "") keys.push({ type: "text", text });
      text = "";
    };
    const push = (type: KeyName): void => {
      flushText();
      keys.push({ type });
    };
    let i = 0;
    while (i < s.length) {
      const ch = s[i]!;
      if (ch !== "\x1b") {
        const control = CONTROL_KEYS[ch];
        if (control) push(control);
        else if (ch >= " " && !(ch >= "\x7f" && ch <= "\x9f")) text += ch;
        i++;
        continue;
      }
      const next = s[i + 1];
      if (next === undefined) {
        carry = s.slice(i);
        break;
      }
      if (next === "[") {
        let j = i + 2;
        while (j < s.length && s[j]! >= " " && s[j]! <= "?") j++;
        if (j >= s.length) {
          if (j - i <= MAX_SEQUENCE) carry = s.slice(i);
          break;
        }
        if (s.startsWith(PASTE_START, i)) {
          flushText();
          paste = { parts: [], tail: "" };
          const rest = collect(s.slice(i + PASTE_START.length), keys);
          if (rest === undefined) return;
          s = rest;
          i = 0;
          continue;
        }
        const key = csiKey(s.slice(i + 2, j), s[j]!);
        if (key) push(key);
        i = j + 1;
        continue;
      }
      if (next === "O") {
        const final = s[i + 2];
        if (final === undefined) {
          carry = s.slice(i);
          break;
        }
        const key = CURSOR_FINALS[final];
        if (key) push(key);
        i += 3;
        continue;
      }
      if (next === "\x1b") {
        // Some terminals send Alt+arrow as ESC plus the arrow's own sequence.
        if (s[i + 2] !== "[") push("esc");
        i++;
        continue;
      }
      const meta = META_KEYS[next];
      if (meta) push(meta);
      else if (next < " ") {
        push("esc");
        i++;
        continue;
      }
      i += 2;
    }
    flushText();
  };

  const onTimeout = (): void => {
    timer = undefined;
    const keys: Key[] = [];
    if (paste) {
      keys.push({ type: "paste", text: cleanPaste(paste.parts.join("")) });
      paste = undefined;
    } else if (carry === "\x1b") {
      keys.push({ type: "esc" });
    }
    carry = "";
    if (keys.length > 0) onKeys(keys);
  };

  return {
    push(data) {
      stopTimer();
      let chunk = typeof data === "string" ? data : decoder.write(data);
      const keys: Key[] = [];
      if (paste) {
        const rest = collect(chunk, keys);
        chunk = rest ?? "";
      }
      if (chunk !== "") {
        const input = carry + chunk;
        carry = "";
        scan(input, keys);
      }
      if (paste) timer = setTimeout(onTimeout, PASTE_WAIT_MS);
      else if (carry !== "") timer = setTimeout(onTimeout, ESCAPE_WAIT_MS);
      if (keys.length > 0) onKeys(keys);
    },
    dispose() {
      stopTimer();
      carry = "";
      paste = undefined;
    },
  };
}
