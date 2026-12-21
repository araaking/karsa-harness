// Cursor arithmetic of the composer buffer: grapheme clusters, words and logical lines.

/** Longest grapheme cluster looked at around the cursor. */
const CLUSTER_WINDOW = 64;

const segmenter = new Intl.Segmenter();

export function previousBoundary(text: string, at: number): number {
  const from = Math.max(0, at - CLUSTER_WINDOW);
  let last = from;
  for (const part of segmenter.segment(text.slice(from, at))) last = from + part.index;
  return last;
}

export function nextBoundary(text: string, at: number): number {
  for (const part of segmenter.segment(text.slice(at, at + CLUSTER_WINDOW))) return at + part.segment.length;
  return text.length;
}

export function previousWord(text: string, at: number): number {
  let i = at;
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(text[i - 1]!)) i--;
  return i;
}

export function nextWord(text: string, at: number): number {
  let i = at;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  while (i < text.length && !/\s/.test(text[i]!)) i++;
  return i;
}

export const lineStart = (text: string, at: number): number => (at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1);

export function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}
