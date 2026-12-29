// Reading the lines of a `.gitignore`: the small subset Karsa itself understands (search walks and the
// checkpoint excludes). Git does the full matching wherever git is the one listing files.
// Backed by Blood's `karsa_search.wasm` when available, with a pure-TS fallback.

import { parseWasmGitignore } from "./search-wasm";

export interface GitignorePattern {
  /** The trimmed line, as written. */
  line: string;
  /** Without the anchoring and directory slashes. */
  pattern: string;
  /** Starts with `/`: relative to the file's own folder only. */
  anchored: boolean;
  /** Ends with `/`: folders only. */
  dirOnly: boolean;
}

function gitignorePatternsTs(text: string): GitignorePattern[] {
  const out: GitignorePattern[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    const pattern = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (pattern === "") continue;
    out.push({ line, pattern, anchored: line.startsWith("/"), dirOnly: line.endsWith("/") });
  }
  return out;
}

/** The patterns of a `.gitignore` text. Comments, blank lines and negations (`!`) are left out. */
export function gitignorePatterns(text: string): GitignorePattern[] {
  return parseWasmGitignore(text) ?? gitignorePatternsTs(text);
}
