// Regex-based symbol outline extractor (TS/JS, Python, Go, Rust) for truncated reads and `repo_map` (F2-11).
// Zero native dependencies; explicitly marked as partial heuristic output.

import { extname } from "node:path";

export interface OutlineSymbol {
  name: string;
  kind: string;
  line: number;
}

const TS_JS_PATTERNS: readonly [string, RegExp][] = [
  ["class", /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/],
  ["interface", /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/],
  ["type", /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/],
  ["enum", /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/],
  ["fn", /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/],
  ["const", /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/],
];

const PY_PATTERNS: readonly [string, RegExp][] = [
  ["class", /^\s*class\s+([A-Za-z_]\w*)/],
  ["def", /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/],
];

const GO_PATTERNS: readonly [string, RegExp][] = [
  ["type", /^type\s+([A-Za-z_]\w*)/],
  ["fn", /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/],
];

const RUST_PATTERNS: readonly [string, RegExp][] = [
  ["struct", /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/],
  ["enum", /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/],
  ["trait", /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/],
  ["impl", /^\s*impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>]*)/],
  ["fn", /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/],
];

function patternsFor(filePath: string): readonly [string, RegExp][] | undefined {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    return TS_JS_PATTERNS;
  }
  if (ext === ".py") return PY_PATTERNS;
  if (ext === ".go") return GO_PATTERNS;
  if (ext === ".rs") return RUST_PATTERNS;
  return undefined;
}

/**
 * Extracts top-level / obvious symbol declarations with 1-based line numbers (partial heuristic).
 * Only declarations after line `afterLine` are listed (a truncated read has shown the earlier ones).
 */
export function extractOutline(filePath: string, text: string, maxSymbols = 40, afterLine = 0): OutlineSymbol[] {
  const patterns = patternsFor(filePath);
  if (!patterns) return [];
  const lines = text.split(/\r?\n/);
  const out: OutlineSymbol[] = [];
  for (let i = afterLine; i < lines.length && out.length < maxSymbols; i++) {
    const line = lines[i]!;
    for (const [kind, re] of patterns) {
      const m = re.exec(line);
      if (m?.[1]) {
        out.push({ name: m[1], kind, line: i + 1 });
        break;
      }
    }
  }
  return out;
}

/** Compact one-block footer listing extracted symbols for truncated `read` responses. */
export function formatOutlineFooter(symbols: readonly OutlineSymbol[]): string {
  if (symbols.length === 0) return "";
  const items = symbols.map((s) => `${s.kind} ${s.name}@L${s.line}`).join(", ");
  return `[outline (partial): ${items}]`;
}
