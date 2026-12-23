// Lenient repair for minor JSON syntax defects in model-generated tool arguments.
// Never invents closing brackets or quotes for truncated input (which risks silent data loss).

export interface RepairedJson {
  value: unknown;
  repairs: string[];
}

function stripCodeFence(text: string): { text: string; stripped: boolean } {
  const trimmed = text.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  if (!match) return { text: trimmed, stripped: false };
  return { text: (match[1] ?? "").trim(), stripped: true };
}

/**
 * Escapes raw C0 control characters (U+0000..U+001F) that appear inside JSON double-quoted strings.
 * Returns `undefined` when a string literal is unterminated (truncated input).
 */
function escapeRawControls(text: string): { text: string; count: number; closed: boolean } {
  let out = "";
  let inString = false;
  let escaped = false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = text.charCodeAt(i);
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      out += ch;
      inString = false;
      continue;
    }
    if (code < 0x20) {
      count++;
      if (code === 0x0a) out += "\\n";
      else if (code === 0x0d) out += "\\r";
      else if (code === 0x09) out += "\\t";
      else out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += ch;
  }
  return { text: out, count, closed: !inString };
}

/**
 * Removes trailing commas immediately before `}` or `]` outside of string literals.
 * Also reports whether every `{`/`[` is balanced and closed.
 */
function removeTrailingCommas(text: string): { text: string; count: number; balanced: boolean } {
  let out = "";
  let inString = false;
  let escaped = false;
  let count = 0;
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch);
      out += ch;
      continue;
    }
    if (ch === "}" || ch === "]") {
      const expected = ch === "}" ? "{" : "[";
      if (stack.length === 0 || stack[stack.length - 1] !== expected) {
        return { text, count: 0, balanced: false };
      }
      stack.pop();
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") {
        count++;
        continue;
      }
    }
    out += ch;
  }
  return { text: out, count, balanced: !inString && stack.length === 0 };
}

/**
 * Attempts narrow, lossless repairs after `JSON.parse` has already failed:
 * code fence stripping, escaping raw control chars inside strings, and removing trailing commas.
 * Returns `undefined` when the input is truncated, unbalanced, or still invalid JSON.
 */
export function parseLenientJson(raw: string): RepairedJson | undefined {
  if (raw.trim() === "") return undefined;
  const repairs: string[] = [];
  let current = raw;

  const fenced = stripCodeFence(current);
  if (fenced.stripped) {
    current = fenced.text;
    repairs.push("code_fence");
  }

  const controls = escapeRawControls(current);
  if (!controls.closed) return undefined;
  if (controls.count > 0) {
    current = controls.text;
    repairs.push("control_chars");
  }

  const commas = removeTrailingCommas(current);
  if (!commas.balanced) return undefined;
  if (commas.count > 0) {
    current = commas.text;
    repairs.push("trailing_comma");
  }

  if (repairs.length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(current);
    return { value, repairs };
  } catch {
    return undefined;
  }
}
