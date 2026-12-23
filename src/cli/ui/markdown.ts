// Zero-dependency token-streaming Markdown renderer for interactive TTY output.
// Plain text is written as it arrives. Only an unresolved tail of the current line is held back: a
// block opener (`#`, `- `, a fence) or an inline delimiter that has not met its closer yet. A
// delimiter that forms nothing is printed as written; the text is never changed otherwise.

import { createTerminalStreamCleaner } from "../../shared/terminal-text";
import { CODE, createInlineRenderer, GUTTER, HEADING, RESET, SGR_ONLY_RE } from "./markdown-inline";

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
  let inList = false;
  let fence: Fence | undefined;
  let closing = { space: 0, run: 0, tail: false }; // Progress towards a closing fence.
  let styles: string[] = [];
  let sawContent = false; // Suppresses empty leading newlines (e.g. "\n\n" before a tool call).
  let lineOpen = false;
  let pending = "";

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

  const inline = createInlineRenderer({
    text,
    emit,
    push,
    pop,
    markContent: () => {
      sawContent = true;
    },
    activeStyles: () => styles.join(""),
  });

  const resetLine = () => {
    mode = "start";
    pre = "";
    indent = 0;
    inline.reset();
  };
  const toInline = (initial: string) => {
    mode = "inline";
    pre = "";
    inline.seed(initial);
  };

  const endStyles = () => {
    if (styles.length === 0) return;
    styles = [];
    emit(RESET);
  };
  const endInline = () => {
    inline.advance(true);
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
      if (ch === "|") inline.setTableRow(true);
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
          else inline.append(part);
          i = end;
        } else {
          blockStart(clean[i]!);
          i++;
        }
      }
      if (mode === "inline") inline.advance(false);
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
      if (mode === "inline") inline.advance(true);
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
