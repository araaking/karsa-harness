// A tiny reader for the frontmatter of a SKILL.md: `---`, single-line `key: value` pairs, `---`.

export interface Frontmatter {
  meta: Record<string, string>;
  body: string;
}

const KEY_VALUE = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/;

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2) {
    const q = v[0];
    if ((q === '"' || q === "'") && v[v.length - 1] === q) return v.slice(1, -1);
  }
  return v;
}

/**
 * Parses the frontmatter at the start of `text`. Only unindented single-line `key: value` lines
 * count (values may be quoted); every other line inside the block is ignored. Returns `undefined`
 * when the text does not start with a `---` line or the block is never closed.
 */
export function parseFrontmatter(text: string): Frontmatter | undefined {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return undefined;
  const meta: Record<string, string> = {};
  // Block lists: a `key:` line with an empty value followed by `- item` lines joins into
  // `key: item1, item2` (the shape discover's listValue reads). Only entered from an EMPTY
  // value, so prose lines starting with `- ` after a scalar value are never swallowed.
  let listKey: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "---") return { meta, body: lines.slice(i + 1).join("\n") };
    const item = /^\s*-[ \t]+(.*)$/.exec(line);
    if (item && listKey !== undefined) {
      const value = unquote(item[1]!);
      meta[listKey] = meta[listKey] ? `${meta[listKey]}, ${value}` : value;
      continue;
    }
    const m = KEY_VALUE.exec(line);
    if (m) {
      meta[m[1]!] = unquote(m[2]!);
      listKey = m[2]!.trim() === "" ? m[1]! : undefined;
    }
  }
  return undefined;
}
