// Long pastes in the composer: each one is a single character in the buffer (so it is edited as one
// unit), shown as a placeholder and expanded again on submit.

/** A paste longer than this gets a placeholder. */
const LONG_PASTE_LINES = 8;
const LONG_PASTE_CHARS = 1000;
/** The first of the private-use characters that stand for a paste. */
const PASTE_BASE = 0x100000;
const PASTE_MARK_RE = /[\u{100000}-\u{10FFFD}]/gu;

export interface PasteStore {
  /** What to insert into the buffer for this pasted text. */
  add(text: string): string;
  /** The buffer as it will be sent. */
  expand(text: string): string;
  /** The buffer as it is drawn (placeholders; a tab takes one column). */
  shown(text: string): string;
}

export function createPasteStore(): PasteStore {
  const pastes = new Map<string, { text: string; label: string }>();
  return {
    add(text) {
      const lines = text.replace(/\n$/, "").split("\n").length;
      if (lines <= LONG_PASTE_LINES && text.length <= LONG_PASTE_CHARS) return text;
      const mark = String.fromCodePoint(PASTE_BASE + pastes.size);
      const size = lines > 1 ? `${lines} lines` : `${text.length.toLocaleString("en-US")} chars`;
      pastes.set(mark, { text, label: `[pasted text #${pastes.size + 1}, ${size}]` });
      return mark;
    },
    expand: (text) => text.replace(PASTE_MARK_RE, (m) => pastes.get(m)?.text ?? m),
    shown: (text) => text.replace(PASTE_MARK_RE, (m) => pastes.get(m)?.label ?? m).replaceAll("\t", " "),
  };
}
