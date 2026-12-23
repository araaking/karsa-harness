// Inline Markdown tokenizer and ANSI formatter for the streaming terminal renderer.

export const RESET = "\x1b[0m";
export const BOLD = "\x1b[1m";
export const ITALIC = "\x1b[3m";
export const CODE = "\x1b[36m";
export const HEADING = "\x1b[1;36m";
export const GUTTER = `\x1b[2m│${RESET} ${CODE}`;
export const SGR_ONLY_RE = /^(?:\x1b\[[0-9;]*m)*$/;

/** A delimiter still unmatched after this much held text is printed literally. */
const HOLD_MAX = 4000;
const MAX_BACKTICKS = 8;
const WAIT = -1;
const NONE = -2;
const DELIMITER_RE = /[`*_|]/g;

const isSpace = (c: string) => /\s/.test(c);
const isPunct = (c: string) => /[\p{P}\p{S}]/u.test(c);
const isAlnum = (c: string) => /[A-Za-z0-9]/.test(c);
const isSlash = (c: string) => c === "/" || c === "\\";

export interface InlineCallbacks {
  text(s: string): void;
  emit(s: string): void;
  push(style: string): void;
  pop(): void;
  markContent(): void;
  activeStyles(): string;
}

export interface InlineRenderer {
  seed(initial: string): void;
  append(part: string): void;
  setTableRow(value: boolean): void;
  advance(eol: boolean): void;
  reset(): void;
}

export function createInlineRenderer(cb: InlineCallbacks): InlineRenderer {
  let buf = ""; // Inline text not yet written.
  let prev = " "; // The character before `buf`.
  let tableRow = false;
  /** Per delimiter kind: no closer exists before this index of `buf`, so no position is searched twice. */
  const noneUntil = new Map<string, number>();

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
      cb.markContent();
      cb.emit(tableRow ? `\x1b[2m│${RESET}${cb.activeStyles()}` : "|");
      return i + 1;
    }
    if (prevAt(i) === "\\") {
      cb.text(c);
      return i + 1;
    }
    const n = runLength(i, end);
    const literal = () => {
      cb.text(c.repeat(n));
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
      cb.push(CODE);
      cb.emit(buf.slice(i + n, close));
    } else if (c === "_" && /^\w+$/.test(buf.slice(i + n, close))) {
      cb.text(buf.slice(i, close + n)); // A name such as __init__, not bold.
      return close + n;
    } else {
      cb.push(n === 1 ? ITALIC : n === 2 ? BOLD : BOLD + ITALIC);
      render(i + n, close, true);
    }
    cb.pop();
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
        cb.text(buf.slice(i, stop));
        i = stop;
        continue;
      }
      const next = delimiter(i, end, eol);
      if (next === WAIT) break;
      i = next;
    }
    return i;
  };

  return {
    seed(initial) {
      buf = initial;
      prev = " ";
    },
    append(part) {
      buf += part;
    },
    setTableRow(value) {
      tableRow = value;
    },
    advance(eol) {
      const done = render(0, buf.length, eol);
      if (done === 0) return;
      prev = buf[done - 1]!;
      buf = buf.slice(done);
      if (noneUntil.size > 0) for (const [key, at] of noneUntil) noneUntil.set(key, at - done);
    },
    reset() {
      buf = "";
      prev = " ";
      tableRow = false;
      if (noneUntil.size > 0) noneUntil.clear();
    },
  };
}
