// Zero-dependency token-streaming Markdown renderer for interactive TTY output.
// Streams every token immediately (no line buffering) and only pauses for 1-3 characters when
// disambiguating markdown openers (`#`, `- `, `*` vs `**`, `` ` `` vs `` ``` ``).

const ANSI_RESET = "\x1b[0m";

export interface MarkdownStream {
  write(chunk: string): void;
  /** Flushes any tiny pending opener buffer (optionally adding a trailing newline). */
  flush(endWithNewline?: boolean): void;
}

/**
 * Formats streamed Markdown text onto `writeOut` for a color TTY without waiting for newlines.
 * Handles fenced code blocks, headings, bullets, blockquotes, bold, italic, and inline code.
 */
export function createMarkdownStream(writeOut: (chunk: string) => void): MarkdownStream {
  let atLineStart = true;
  let lineBuf = ""; // Holds only ambiguous line-start chars (<= 3 chars, or fence info line).
  let pendingStar = false; // Saw a single `*` inside text; waiting 1 char for `*` vs `**`.
  let pendingBacktick = false; // Saw a single `` ` `` inside text.
  let pendingUnder = false; // Saw a single `_` inside text; waiting 1 char for `_` vs `__`.
  let inBold = false;
  let inItalic = false;
  let inCodeSpan = false;
  let inCodeBlock = false;
  let inCodeHeader = false; // Reading language name after opening ``` until `\n`.
  let inHeading = false;
  let sawContent = false; // Suppresses empty leading newlines (e.g. "\n\n" before a tool call).
  let prevChar = "\n";
  let pendingOut = "";

  const emit = (s: string) => {
    if (s !== "") pendingOut += s;
  };
  const drain = () => {
    if (pendingOut !== "") {
      const chunk = pendingOut;
      pendingOut = "";
      writeOut(chunk);
    }
  };

  const resetInlineStyles = () => {
    if (inBold || inItalic || inCodeSpan || inHeading) {
      emit(ANSI_RESET);
      inBold = false;
      inItalic = false;
      inCodeSpan = false;
      inHeading = false;
    }
  };

  const endLine = () => {
    if (inCodeHeader) {
      const lang = lineBuf.trim();
      lineBuf = "";
      inCodeHeader = false;
      inCodeBlock = true;
      sawContent = true;
      emit(`\x1b[2m╭─${lang ? ` ${lang}` : ""}${ANSI_RESET}\n`);
      atLineStart = true;
      prevChar = "\n";
      return;
    }
    if (pendingStar) {
      pendingStar = false;
      if (inItalic) {
        emit(ANSI_RESET);
        inItalic = false;
      } else {
        emit("*");
      }
    }
    if (pendingUnder) {
      pendingUnder = false;
      emit("_");
    }
    if (pendingBacktick) {
      pendingBacktick = false;
      emit("`");
    }
    if (inCodeBlock) {
      emit(`${ANSI_RESET}\n`);
      atLineStart = true;
      prevChar = "\n";
      return;
    }
    if (!sawContent && atLineStart && lineBuf.trim() === "") {
      lineBuf = "";
      return;
    }
    if (lineBuf !== "") {
      flushLineStartAsPlain();
    }
    resetInlineStyles();
    emit("\n");
    atLineStart = true;
    prevChar = "\n";
  };

  const flushLineStartAsPlain = () => {
    const raw = lineBuf;
    lineBuf = "";
    atLineStart = false;
    if (raw === "") return;
    sawContent = true;
    if (inCodeBlock) {
      emit(`\x1b[2m│${ANSI_RESET} \x1b[36m${raw}`);
      return;
    }
    // Emit buffered opener chars through the inline handler without infinite recursion.
    for (let i = 0; i < raw.length; i++) emitInline(raw[i]!);
  };

  const emitInline = (ch: string) => {
    if (inCodeSpan) {
      if (ch === "`") {
        emit(inHeading ? "\x1b[1;36m" : ANSI_RESET);
        inCodeSpan = false;
      } else {
        emit(ch);
      }
      prevChar = ch;
      return;
    }

    if (pendingStar) {
      pendingStar = false;
      if (ch === "*") {
        inBold = !inBold;
        emit(inBold ? "\x1b[1m" : inHeading ? "\x1b[1;36m" : ANSI_RESET);
        prevChar = "*";
        return;
      }
      if (inItalic && !/\s/.test(prevChar)) {
        inItalic = false;
        emit(inHeading ? "\x1b[1;36m" : ANSI_RESET);
        emitInline(ch);
        return;
      }
      if (!inItalic && ch !== " " && !/[A-Za-z0-9]/.test(prevChar)) {
        inItalic = true;
        emit("\x1b[3m");
        emitInline(ch);
        return;
      }
      emit("*");
      emitInline(ch);
      return;
    }

    if (pendingUnder) {
      pendingUnder = false;
      if (ch === "_") {
        inBold = !inBold;
        emit(inBold ? "\x1b[1m" : inHeading ? "\x1b[1;36m" : ANSI_RESET);
        prevChar = "_";
        return;
      }
      emit("_");
      emitInline(ch);
      return;
    }

    if (pendingBacktick) {
      pendingBacktick = false;
      inCodeSpan = true;
      emit("\x1b[36m");
      emitInline(ch);
      return;
    }

    if (ch === "`") {
      sawContent = true;
      pendingBacktick = true;
      return;
    }
    if (ch === "*") {
      sawContent = true;
      pendingStar = true;
      return;
    }
    if (ch === "_") {
      sawContent = true;
      pendingUnder = true;
      return;
    }
    if (ch === "|" && !inCodeSpan && !inCodeBlock) {
      sawContent = true;
      emit(`\x1b[2m│${ANSI_RESET}`);
      prevChar = ch;
      return;
    }
    if (ch !== " " && ch !== "\t") sawContent = true;
    emit(ch);
    prevChar = ch;
  };

  const handleLineStart = (ch: string) => {
    if (ch === "\r") return;
    if (ch === "\n") {
      endLine();
      return;
    }

    if (inCodeBlock) {
      // Only wait when the line starts with backticks (possible closing ```).
      if (lineBuf === "" && ch !== "`") {
        atLineStart = false;
        sawContent = true;
        emit(`\x1b[2m│${ANSI_RESET} \x1b[36m${ch}`);
        prevChar = ch;
        return;
      }
      lineBuf += ch;
      if (ch === "`" && lineBuf.length < 3) return;
      if (lineBuf === "```") {
        lineBuf = "";
        inCodeBlock = false;
        emit(`\x1b[2m╰─${ANSI_RESET}`);
        atLineStart = false;
        // Swallow trailing chars on closing fence line by waiting for newline if needed.
        prevChar = "`";
        return;
      }
      flushLineStartAsPlain();
      return;
    }

    if (lineBuf === "") {
      if (ch === " " || ch === "\t") {
        if (sawContent) emit(ch);
        prevChar = ch;
        return;
      }
      if (ch === "#" || ch === "-" || ch === "*" || ch === ">" || ch === "`" || ch === "|") {
        lineBuf = ch;
        return;
      }
      atLineStart = false;
      sawContent = true;
      emitInline(ch);
      return;
    }

    const first = lineBuf[0]!;
    if (first === "`") {
      lineBuf += ch;
      if (ch === "`" && lineBuf.length < 3) return;
      if (lineBuf === "```") {
        lineBuf = "";
        inCodeHeader = true;
        atLineStart = false;
        return;
      }
      flushLineStartAsPlain();
      return;
    }
    if (first === "#") {
      if (ch === "#" && lineBuf.length < 6) {
        lineBuf += ch;
        return;
      }
      if (ch === " ") {
        lineBuf = "";
        atLineStart = false;
        inHeading = true;
        sawContent = true;
        emit("\x1b[1;36m");
        prevChar = " ";
        return;
      }
      flushLineStartAsPlain();
      emitInline(ch);
      return;
    }
    if (first === "-" || first === "*") {
      if (lineBuf.length === 1 && ch === " ") {
        lineBuf = "";
        atLineStart = false;
        sawContent = true;
        emit(`\x1b[36m•${ANSI_RESET} `);
        prevChar = " ";
        return;
      }
      // "**bold" at start of line: release immediately into inline bold mode.
      flushLineStartAsPlain();
      emitInline(ch);
      return;
    }
    if (first === ">") {
      if (lineBuf.length === 1 && ch === " ") {
        lineBuf = "";
        atLineStart = false;
        sawContent = true;
        emit(`\x1b[2m│${ANSI_RESET} `);
        prevChar = " ";
        return;
      }
      flushLineStartAsPlain();
      emitInline(ch);
      return;
    }
    if (first === "|") {
      flushLineStartAsPlain();
      emitInline(ch);
      return;
    }
    flushLineStartAsPlain();
    emitInline(ch);
  };

  return {
    write(chunk) {
      if (chunk === "") return;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i]!;
        if (ch === "\r") continue;
        if (inCodeHeader) {
          if (ch === "\n") endLine();
          else lineBuf += ch;
          continue;
        }
        if (ch === "\n") {
          endLine();
          continue;
        }
        if (atLineStart) handleLineStart(ch);
        else if (inCodeBlock) {
          sawContent = true;
          emit(ch);
          prevChar = ch;
        } else {
          emitInline(ch);
        }
      }
      drain();
    },
    flush(endWithNewline = false) {
      if (inCodeHeader) {
        const lang = lineBuf.trim();
        lineBuf = "";
        inCodeHeader = false;
        inCodeBlock = true;
        sawContent = true;
        emit(`\x1b[2m╭─${lang ? ` ${lang}` : ""}${ANSI_RESET}\n`);
      } else if (lineBuf !== "") {
        flushLineStartAsPlain();
      }
      if (pendingStar) {
        pendingStar = false;
        emit(inItalic ? ANSI_RESET : "*");
        inItalic = false;
      }
      if (pendingUnder) {
        pendingUnder = false;
        emit("_");
      }
      if (pendingBacktick) {
        pendingBacktick = false;
        emit("`");
      }
      resetInlineStyles();
      if (endWithNewline && sawContent && !atLineStart) {
        emit("\n");
        atLineStart = true;
        prevChar = "\n";
      }
      if (endWithNewline) {
        inCodeBlock = false;
        sawContent = false;
      }
      drain();
    },
  };
}
