// Cleaning of untrusted text (model output, tool output, file names) before it is shown or stored.

const TERMINAL_CONTROL_RE =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x90-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x90-\x9f]*(?:\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b.|[\x00-\x1f\x7f-\x9f]/g;

/** Removes OSC/CSI/DCS/ESC escape sequences and every C0/C1 control character (newline and tab too). */
export function stripTerminalControls(text: string): string {
  return text.replace(TERMINAL_CONTROL_RE, "");
}

/** Like `stripTerminalControls`, but keeps `\n` and `\t`; `\r\n` becomes `\n`. For multi-line text. */
export function stripTerminalControlsMultiline(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(TERMINAL_CONTROL_RE, (m) => (m === "\n" || m === "\t" ? m : ""));
}

/** Bidi controls and zero-width characters: not drawn, yet able to reorder or split what a reader sees. */
const INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Spells each of those out as `\u{XXXX}`, so text that asks for approval cannot look unlike what it does. */
export function revealInvisible(text: string): string {
  return text.replace(INVISIBLE_RE, (c) => `\\u{${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}}`);
}

const STREAM_DIRTY_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** An unterminated OSC/DCS string is given up after this much, so it cannot swallow a whole answer. */
const STREAM_STRING_MAX = 4096;

export interface TerminalStreamCleaner {
  /** The printable part of the next chunk; escape sequences may be split across chunks. */
  push(chunk: string): string;
  /** Forgets a half-read sequence (end of a message). */
  reset(): void;
}

/** `stripTerminalControlsMultiline` for text that arrives in pieces (`\r` is dropped too). */
export function createTerminalStreamCleaner(): TerminalStreamCleaner {
  let state: "text" | "esc" | "intermediate" | "csi" | "string" = "text";
  let stringLength = 0;
  const openString = () => {
    state = "string";
    stringLength = 0;
  };
  return {
    push(chunk) {
      if (state === "text" && !STREAM_DIRTY_RE.test(chunk)) return chunk;
      let out = "";
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk.charCodeAt(i);
        if (state === "string") {
          if (c === 0x07 || c === 0x9c || c === 0x18 || c === 0x1a) state = "text";
          else if (c === 0x1b) state = "esc";
          else if (c === 0x0a || ++stringLength > STREAM_STRING_MAX) {
            state = "text";
            i--;
          }
          continue;
        }
        if (state === "esc") {
          if (c === 0x5b) state = "csi";
          else if (c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) openString();
          else if (c >= 0x20 && c <= 0x2f) state = "intermediate";
          else {
            state = "text";
            if (c < 0x30 || c > 0x7e) i--;
          }
          continue;
        }
        if (state === "intermediate" || state === "csi") {
          const last = state === "csi" ? 0x3f : 0x2f;
          if (c >= 0x20 && c <= last) continue;
          const final = state === "csi" ? 0x40 : 0x30;
          state = "text";
          if (c < final || c > 0x7e) i--;
          continue;
        }
        if (c === 0x1b) state = "esc";
        else if (c === 0x9b) state = "csi";
        else if (c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f)) openString();
        else if (c === 0x0a || c === 0x09 || (c >= 0x20 && (c < 0x7f || c > 0x9f))) out += chunk[i];
      }
      return out;
    },
    reset() {
      state = "text";
    },
  };
}
