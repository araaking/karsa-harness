// Zero-dependency token-streaming Markdown renderer for interactive TTY output.
// Plain text is written as it arrives. Only an unresolved tail of the current line is held back: a
// block opener (`#`, `- `, a fence) or an inline delimiter that has not met its closer yet. A
// delimiter that forms nothing is printed as written; the text is never changed otherwise.

import { createTerminalStreamCleaner } from "../../shared/terminal-text";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const ITALIC = "\x1b[3m";
const CODE = "\x1b[36m";
const HEADING = "\x1b[1;36m";
const GUTTER = `\x1b[2m│${RESET} ${CODE}`;
/** A delimiter still unmatched after this much held text is printed literally. */
const HOLD_MAX = 4000;
const MAX_BACKTICKS = 8;
const WAIT = -1;
const NONE = -2;
const DELIMITER_RE = /[`*_|]/g;
const SGR_ONLY_RE = /^(?:\x1b\[[0-9;]*m)*$/;

const isSpace = (c: string) => /\s/.test(c);
const isPunct = (c: string) => /[\p{P}\p{S}]/u.test(c);
const isAlnum = (c: string) => /[A-Za-z0-9]/.test(c);
const isSlash = (c: string) => c === "/" || c === "\\";

export interface MarkdownStream {
  write(chunk: string): void;
  /** Writes what is held back; with `endWithNewline` the answer is over and all state is reset. */
  flush(endWithNewline?: boolean): void;
}

interface Fence {
  char: string;
  length: number;
  indent: number;
}

/**
 * Formats streamed Markdown text onto `writeOut` for a color TTY without waiting for newlines.
 * Handles fenced code blocks, headings, bullets, blockquotes, table rows, bold, italic and inline
 * code. Control characters and escape sequences in the input are removed.
 */
export function createMarkdownStream(writeOut: (chunk: string) => void): MarkdownStream {
  const cleaner = createTerminalStreamCleaner();
  /** `start`: block opener undecided. `fence`: reading an opening fence line. */
  let mode: "start" | "inline" | "fence" | "codeStart" | "code" = "start";
  let pre = ""; // Undecided text in `start`, `fence` and `codeStart`.
  let indent = 0;
  let buf = ""; // Inline text not yet written.
  let prev = " "; // The character before `buf`.
  let tableRow = false;
  let inList = false;
  let fence: Fence | undefined;
  let closing = { space: 0, run: 0, tail: false }; // Progress towards a closing fence.
  let styles: string[] = [];
  let sawContent = false; // Suppresses empty leading newlines (e.g. "\n\n" before a tool call).
  let lineOpen = false;
  let pending = "";
  /** Per delimiter kind: no closer exists before this index of `buf`, so no position is searched twice. */
  const noneUntil = new Map<string, number>();

  const emit = (s: string) => {
    if (s === "") return;
    pending += s;
    if (s.endsWith("\n")) lineOpen = false;
    else if (s.charCodeAt(0) !== 0x1b || !SGR_ONLY_RE.test(s)) lineOpen = true;
  };
  const drain = () => {
    if (pending === "") return;
    const chunk = pending;
    pending = "";
    writeOut(chunk);
  };
  const text = (s: string) => {
    if (/\S/.test(s)) sawContent = true;
    emit(s);
  };
  const push = (style: string) => {
    sawContent = true;
    styles.push(style);
    emit(style);
  };
  const pop = () => {
    styles.pop();
    emit(RESET + styles.join(""));
  };

  const resetLine = () => {
    mode = "start";
    pre = "";
    buf = "";
    prev = " ";
    indent = 0;
    tableRow = false;
    if (noneUntil.size > 0) noneUntil.clear();
  };
  const toInline = (initial: string) => {
    mode = "inline";
    pre = "";
    buf = initial;
    prev = " ";
  };

  const prevAt = (i: number) => (i > 0 ? buf[i - 1]! : prev);

  // CommonMark flanking rules, plus: a star run touching a path separator is part of a glob, and
  // one between two ASCII letters or digits is an operator.
  const canOpen = (i: number, n: number): boolean => {
    const before = prevAt(i);
    const after = buf[i + n] ?? " ";
    const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
    if (!left) return false;
    if (buf[i] === "*") {
      if (isAlnum(before) && (n === 1 || isAlnum(after))) return false;
      return !isSlash(after) && !(isSlash(before) && isPunct(after));
    }
    const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
    return n > 1 && (!right || isPunct(before));
  };
  const canClose = (i: number, n: number): boolean => {
    const before = prevAt(i);
    const after = buf[i + n] ?? " ";
    const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
    if (!right) return false;
    if (buf[i] === "*") return !isSlash(before);
    const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
    return !isAlnum(after) && (!left || isPunct(after));
  };

  const runLength = (i: number, end: number): number => {
    let n = 1;
    while (i + n < end && buf[i + n] === buf[i]) n++;
    return n;
  };

  /** Start of the next run of exactly `n` backticks, `WAIT` if more input may bring it, or `NONE`. */
  const findBackticks = (from: number, n: number, end: number, eol: boolean): number => {
    const key = `\`${n}`;
    let p = Math.max(from, noneUntil.get(key) ?? 0);
    while (p < end) {
      const at = buf.indexOf("`", p);
      if (at < 0 || at >= end) break;
      const m = runLength(at, end);
      if (at + m === end && !eol) {
        noneUntil.set(key, at);
        return WAIT;
      }
      if (m === n) return at;
      p = at + m;
    }
    noneUntil.set(key, end);
    return eol ? NONE : WAIT;
  };

  /** Like `findBackticks` for a `*` / `_` closer; code spans on the way are skipped. */
  const findCloser = (c: string, n: number, from: number, end: number, eol: boolean): number => {
    const key = `${c}${n}`;
    let p = Math.max(from, noneUntil.get(key) ?? 0);
    while (p < end) {
      const ch = buf[p]!;
      if (ch !== c && ch !== "`") {
        p++;
        continue;
      }
      const m = runLength(p, end);
      if (p + m === end && !eol) {
        noneUntil.set(key, p);
        return WAIT;
      }
      if (ch === c) {
        if (m === n && p > from && prevAt(p) !== "\\" && canClose(p, n)) return p;
      } else if (m <= MAX_BACKTICKS) {
        const close = findBackticks(p + m, m, end, eol);
        if (close === WAIT) {
          noneUntil.set(key, p);
          return WAIT;
        }
        if (close !== NONE) {
          p = close + m;
          continue;
        }
      }
      p += m;
    }
    noneUntil.set(key, end);
    return eol ? NONE : WAIT;
  };

  /** Writes what starts with the delimiter at `i`; returns the next index, or `WAIT`. */
  const delimiter = (i: number, end: number, eol: boolean): number => {
    const c = buf[i]!;
    if (c === "|") {
      sawContent = true;
      emit(tableRow ? `\x1b[2m│${RESET}${styles.join("")}` : "|");
      return i + 1;
    }
    if (prevAt(i) === "\\") {
      text(c);
      return i + 1;
    }
    const n = runLength(i, end);
    const literal = () => {
      text(c.repeat(n));
      return i + n;
    };
    const hold = () => (buf.length - i > HOLD_MAX ? literal() : WAIT);
    if (n > (c === "`" ? MAX_BACKTICKS : 3)) return literal();
    if (i + n === end && !eol) return hold();
    if (c !== "`" && !canOpen(i, n)) return literal();
    const close = c === "`" ? findBackticks(i + n, n, end, eol) : findCloser(c, n, i + n, end, eol);
    if (close === WAIT) return hold();
    if (close === NONE) return literal();
    if (c === "`") {
      push(CODE);
      emit(buf.slice(i + n, close));
    } else if (c === "_" && /^\w+$/.test(buf.slice(i + n, close))) {
      text(buf.slice(i, close + n)); // A name such as __init__, not bold.
      return close + n;
    } else {
      push(n === 1 ? ITALIC : n === 2 ? BOLD : BOLD + ITALIC);
      render(i + n, close, true);
    }
    pop();
    return close + n;
  };

  /** Writes `buf[from, end)` as inline Markdown; returns how far it got. */
  const render = (from: number, end: number, eol: boolean): number => {
    let i = from;
    while (i < end) {
      DELIMITER_RE.lastIndex = i;
      const found = DELIMITER_RE.exec(buf)?.index ?? end;
      const stop = Math.min(found, end);
      if (stop > i) {
        text(buf.slice(i, stop));
        i = stop;
        continue;
      }
      const next = delimiter(i, end, eol);
      if (next === WAIT) break;
      i = next;
    }
    return i;
  };

  const advance = (eol: boolean) => {
    const done = render(0, buf.length, eol);
    if (done === 0) return;
    prev = buf[done - 1]!;
    buf = buf.slice(done);
    if (noneUntil.size > 0) for (const [key, at] of noneUntil) noneUntil.set(key, at - done);
  };

  const endStyles = () => {
    if (styles.length === 0) return;
    styles = [];
    emit(RESET);
  };
  const endInline = () => {
    advance(true);
    endStyles();
    emit("\n");
    resetLine();
  };

  const startCodeLine = () => {
    mode = "codeStart";
    pre = "";
    closing = { space: 0, run: 0, tail: false };
  };
  const openFence = () => {
    const char = pre[0]!;
    let length = 0;
    while (pre[length] === char) length++;
    const info = pre.slice(length).trim();
    if (char === "`" && info.includes("`")) {
      // Inline code at the start of a line, not a fence.
      toInline(pre);
      endInline();
      return;
    }
    fence = { char, length, indent };
    sawContent = true;
    emit(`\x1b[2m╭─${info ? ` ${info}` : ""}${RESET}\n`);
    startCodeLine();
  };
  const isClosed = () => closing.run >= fence!.length;
  const closeFence = () => {
    emit(`${" ".repeat(fence!.indent)}\x1b[2m╰─${RESET}`);
    fence = undefined;
  };
  const codeContent = () => {
    sawContent = true;
    // The gutter lines up with the fence; the code loses the indentation it only had because of it.
    let shared = 0;
    while (shared < fence!.indent && (pre[shared] === " " || pre[shared] === "\t")) shared++;
    emit(" ".repeat(fence!.indent) + GUTTER + pre.slice(shared));
    mode = "code";
    pre = "";
  };

  /** One character of a line whose kind is not decided yet (never a newline). */
  const blockStart = (ch: string) => {
    const blank = ch === " " || ch === "\t";
    if (mode === "fence") {
      pre += ch;
      return;
    }
    if (mode === "codeStart") {
      if (blank && closing.run === 0 && closing.space < fence!.indent + 3) closing.space++;
      else if (ch === fence!.char && !closing.tail) closing.run++;
      else if (blank && isClosed()) closing.tail = true;
      else {
        codeContent();
        emit(ch);
        return;
      }
      pre += ch;
      return;
    }
    if (pre === "") {
      if (blank) {
        indent++;
        if (sawContent) emit(ch);
        return;
      }
      if ("#-*>`~".includes(ch)) {
        pre = ch;
        return;
      }
      if (ch === "|") tableRow = true;
      if (/\d/.test(ch)) inList = true;
      else if (indent === 0) inList = false;
      toInline(ch);
      return;
    }
    const first = pre[0]!;
    if (first === "`" || first === "~") {
      if (ch !== first) toInline(pre + ch);
      else {
        pre += ch;
        if (pre.length < 3) return;
        if (indent <= 3 || inList) mode = "fence";
        else toInline(pre);
      }
      return;
    }
    if (first === "#") {
      if (ch === "#" && pre.length < 6) pre += ch;
      else if (ch === " ") {
        toInline("");
        push(HEADING);
      } else toInline(pre + ch);
      return;
    }
    if (ch !== " ") {
      toInline(pre + ch);
      return;
    }
    sawContent = true;
    if (first === ">") {
      emit(`\x1b[2m│${RESET} `);
      toInline("");
    } else {
      // A list item: what follows the bullet may open a block of its own (a fence).
      emit(`${CODE}•${RESET} `);
      inList = true;
      indent += 2;
      pre = "";
    }
  };

  const newline = () => {
    if (mode === "inline") endInline();
    else if (mode === "fence") openFence();
    else if (mode === "code") {
      emit(`${RESET}\n`);
      startCodeLine();
    } else if (mode === "codeStart") {
      if (isClosed()) {
        closeFence();
        emit("\n");
        resetLine();
        return;
      }
      if (pre !== "") codeContent();
      emit(`${RESET}\n`);
      startCodeLine();
    } else if (pre !== "") {
      toInline(pre);
      endInline();
    } else {
      if (sawContent) emit("\n");
      resetLine();
    }
  };

  return {
    write(chunk) {
      const clean = cleaner.push(chunk);
      let i = 0;
      while (i < clean.length) {
        if (clean[i] === "\n") {
          newline();
          i++;
        } else if (mode === "inline" || mode === "code") {
          let end = clean.indexOf("\n", i);
          if (end < 0) end = clean.length;
          const part = clean.slice(i, end);
          if (mode === "code") emit(part);
          else buf += part;
          i = end;
        } else {
          blockStart(clean[i]!);
          i++;
        }
      }
      if (mode === "inline") advance(false);
      drain();
    },
    flush(endWithNewline = false) {
      if (mode === "fence") openFence();
      if (mode === "codeStart" && pre !== "") {
        if (isClosed()) {
          closeFence();
          resetLine();
        } else codeContent();
      }
      if (mode === "start" && pre !== "") toInline(pre);
      if (mode === "inline") advance(true);
      endStyles();
      if (mode === "code") emit(RESET);
      if (endWithNewline) {
        if (lineOpen) emit("\n");
        resetLine();
        fence = undefined;
        inList = false;
        sawContent = false;
        cleaner.reset();
      }
      drain();
    },
  };
}
