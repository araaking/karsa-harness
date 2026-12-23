// A tiny reader for the frontmatter of a Markdown file (skills, project rules): `---`, `key: value`
// pairs (single-line, block lists, and `>` / `|` block scalars), `---`.

export interface Frontmatter {
  meta: Record<string, string>;
  body: string;
  /** Strict mode only: why the block cannot be trusted. `meta` may then miss keys: do not use it. */
  error?: string;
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

/** `>`, `|`, `>-`, `|+`, `>2`, `|-1` ... optionally followed by a `# comment`. */
const BLOCK_SCALAR = /^([>|])(?:([+-])([1-9])?|([1-9])([+-])?)?[ \t]*(?:#.*)?$/;

/**
 * Reads the indented lines of a YAML block scalar into a string. `>` folds (a line break between
 * two ordinary lines becomes a space, a blank line a line break, more-indented lines keep theirs);
 * `|` keeps every line break. Trailing line breaks are dropped (`+` keeps them), because every
 * consumer of a frontmatter value treats it as a trimmed string.
 */
function blockScalar(style: string, chomp: string | undefined, indicator: string | undefined, raw: string[]): string {
  let indent = indicator !== undefined ? Number(indicator) : -1;
  if (indent < 0) {
    for (const l of raw) {
      if (l.trim() !== "") {
        indent = l.length - l.trimStart().length;
        break;
      }
    }
  }
  const lines = raw.map((l) => (l.trim() === "" ? "" : l.slice(Math.min(indent, l.length - l.trimStart().length))));
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  const trailing = lines.length - end;
  const content = lines.slice(0, end);
  let out: string;
  if (style === "|") {
    out = content.join("\n");
  } else {
    out = "";
    let blanks = 0;
    let prev: string | undefined;
    for (const line of content) {
      if (line === "") {
        blanks++;
        continue;
      }
      if (prev === undefined) {
        out = line;
      } else {
        const keepsBreaks = /^[ \t]/.test(line) || /^[ \t]/.test(prev);
        out += blanks > 0 ? "\n".repeat(keepsBreaks ? blanks + 1 : blanks) + line : (keepsBreaks ? "\n" : " ") + line;
      }
      prev = line;
      blanks = 0;
    }
  }
  return chomp === "+" && out !== "" ? out + "\n".repeat(trailing + 1) : out;
}

/**
 * Parses the frontmatter at the start of `text`. Only unindented single-line `key: value` lines
 * count (values may be quoted); by default every other line inside the block is ignored. Returns
 * `undefined` when the text does not start with a `---` line or the block is never closed.
 *
 * With `strict` (for a file whose keys restrict something, where a lost line would widen it) every
 * line must be a `key: value`, a list item of the key above, part of a block scalar, a `#` comment
 * or blank, and no key may come twice. Anything else sets `error`, as do a block that is never
 * closed and one that starts after the first line.
 */
export function parseFrontmatter(text: string, options: { strict?: boolean } = {}): Frontmatter | undefined {
  const strict = options.strict === true;
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    if (!strict || lines.find((l) => l.trim() !== "")?.trim() !== "---") return undefined;
    return { meta: {}, body: "", error: "the frontmatter must start with `---` on the first line" };
  }
  const meta: Record<string, string> = {};
  let error: string | undefined;
  const refuse = (index: number, why: string): void => {
    if (strict) error ??= `line ${index + 1} ${why}: ${JSON.stringify(lines[index]!.slice(0, 60))}`;
  };
  // Block lists: a `key:` line with an empty value followed by `- item` lines joins into
  // `key: item1, item2` (the shape discover's listValue reads). Only entered from an EMPTY
  // value, so prose lines starting with `- ` after a scalar value are never swallowed.
  let listKey: string | undefined;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    // Strict: an indented `---` must not end the block early and push the keys below into the body.
    if (strict ? /^---[ \t]*$/.test(line) : line.trim() === "---") {
      return { meta, body: lines.slice(i + 1).join("\n"), ...(error !== undefined ? { error } : {}) };
    }
    const item = /^\s*-[ \t]+(.*)$/.exec(line);
    if (item && listKey !== undefined) {
      const value = unquote(item[1]!);
      meta[listKey] = meta[listKey] ? `${meta[listKey]}, ${value}` : value;
      continue;
    }
    const m = KEY_VALUE.exec(line);
    if (m) {
      if (Object.hasOwn(meta, m[1]!)) refuse(i, "gives a key a second time");
      const scalar = BLOCK_SCALAR.exec(m[2]!.trim());
      if (scalar) {
        // Collect the indented (or blank) lines that belong to the block scalar.
        let j = i + 1;
        while (j < lines.length && (lines[j]!.trim() === "" || /^[ \t]/.test(lines[j]!))) j++;
        meta[m[1]!] = blockScalar(scalar[1]!, scalar[2] ?? scalar[5], scalar[3] ?? scalar[4], lines.slice(i + 1, j));
        listKey = undefined;
        i = j - 1;
        continue;
      }
      meta[m[1]!] = unquote(m[2]!);
      listKey = m[2]!.trim() === "" ? m[1]! : undefined;
    } else if (!/^\s*(#.*)?$/.test(line)) {
      refuse(i, "cannot be read");
    }
  }
  return strict ? { meta, body: "", error: "the frontmatter block is never closed (---)" } : undefined;
}
