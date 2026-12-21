// Zero-dependency line-buffered streaming Markdown renderer for interactive TTY output.
// Holds only the incomplete trailing line so inline markers (`**bold**`, `` `code` ``) never flicker.

const ANSI_RESET = "\x1b[0m";

export interface MarkdownStream {
  write(chunk: string): void;
  /** Flushes any buffered partial line (optionally adding a trailing newline if text was open). */
  flush(endWithNewline?: boolean): void;
}

function renderInline(line: string): string {
  // Process inline code first so markdown characters inside backticks stay literal.
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end > i + 1) {
        const code = line.slice(i + 1, end);
        out += `\x1b[36m${code}${ANSI_RESET}`;
        i = end + 1;
        continue;
      }
    }
    if (line[i] === "*" && line[i + 1] === "*") {
      const end = line.indexOf("**", i + 2);
      if (end > i + 2) {
        out += `\x1b[1m${line.slice(i + 2, end)}${ANSI_RESET}`;
        i = end + 2;
        continue;
      }
    }
    if (line[i] === "_" && line[i + 1] === "_") {
      const end = line.indexOf("__", i + 2);
      if (end > i + 2) {
        out += `\x1b[1m${line.slice(i + 2, end)}${ANSI_RESET}`;
        i = end + 2;
        continue;
      }
    }
    if (line[i] === "*" && line[i + 1] !== " " && line[i + 1] !== undefined) {
      const prev = i === 0 ? " " : line[i - 1]!;
      if (!/[A-Za-z0-9]/.test(prev)) {
        const end = line.indexOf("*", i + 1);
        if (end > i + 1 && line[end - 1] !== " ") {
          out += `\x1b[3m${line.slice(i + 1, end)}${ANSI_RESET}`;
          i = end + 1;
          continue;
        }
      }
    }
    out += line[i]!;
    i++;
  }
  return out;
}

/**
 * Formats streamed Markdown text onto `writeOut` for a color TTY.
 * Handles fenced code blocks, headings, bullets, bold, italic, and inline code.
 */
export function createMarkdownStream(writeOut: (chunk: string) => void): MarkdownStream {
  let pending = "";
  let inCode = false;

  const formatLine = (raw: string): string => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const fence = /^(\s*)```(.*)$/.exec(line);
    if (fence) {
      inCode = !inCode;
      const lang = (fence[2] ?? "").trim();
      if (inCode) return `\x1b[2m╭─${lang ? ` ${lang}` : ""}\x1b[0m`;
      return `\x1b[2m╰─\x1b[0m`;
    }
    if (inCode) {
      return `\x1b[2m│\x1b[0m \x1b[36m${line}${ANSI_RESET}`;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      return `\x1b[1;36m${renderInline(heading[2] ?? "")}${ANSI_RESET}`;
    }
    const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      return `${bullet[1] ?? ""}\x1b[36m•\x1b[0m ${renderInline(bullet[2] ?? "")}`;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      return `\x1b[2m│\x1b[0m ${renderInline(quote[1] ?? "")}`;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      return `\x1b[2m────────────────────────────${ANSI_RESET}`;
    }
    return renderInline(line);
  };

  return {
    write(chunk) {
      if (chunk === "") return;
      pending += chunk;
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        writeOut(`${formatLine(line)}\n`);
        nl = pending.indexOf("\n");
      }
    },
    flush(endWithNewline = false) {
      if (pending !== "") {
        writeOut(formatLine(pending));
        pending = "";
        if (endWithNewline) writeOut("\n");
      }
      if (endWithNewline) inCode = false;
    },
  };
}
