// Pure architecture scanner. Takes {path, source} pairs (paths relative to the
// repo root with forward slashes, e.g. "src/core/loop.ts") and returns violations.

export interface SourceFile {
  path: string;
  source: string;
}

export type Rule =
  | "import-boundary"
  | "forbidden-core-llm"
  | "forbidden-acp"
  | "forbidden-shared"
  | "memory-rule"
  | "unknown-module"
  | "opaque-import"
  | "cli-area";

export interface Violation {
  path: string;
  rule: Rule;
  message: string;
}

// `shared` is the leaf layer: everybody may import it, it imports nothing from the project.
const ALLOWED_IMPORTS: Record<string, string[]> = {
  shared: ["shared"],
  core: ["core", "shared"],
  llm: ["llm", "shared"],
  config: ["config", "shared"],
  tools: ["tools", "core", "config", "shared"],
  permissions: ["permissions", "core", "config", "shared"],
  memory: ["memory", "core", "config", "shared"],
  prompt: ["prompt", "core", "config", "shared"],
  skills: ["skills", "core", "config", "shared"],
  review: ["review", "core", "shared"],
  // v0.3: the protocol layer sees only core; the MCP client is a tier-mate of tools/memory/skills.
  acp: ["acp", "core", "shared"],
  mcp: ["mcp", "core", "config", "shared"],
  cli: ["cli", "core", "llm", "tools", "permissions", "memory", "config", "prompt", "skills", "review", "acp", "mcp", "shared"],
};

// The compiled Blood kernels are data, not project code. Their loaders import them as files, which
// is what makes `bun build --compile` embed them; nothing else outside src/ is reachable this way.
const KERNEL_LOADERS: ReadonlySet<string> = new Set(["shared", "permissions"]);
const KERNEL_FILE = /^blood\/[^/]+\/[^/]+\.wasm$/;

// Forbidden text inside src/core and src/llm. Matched against the raw source.
const ANSI: { label: string; pattern: RegExp } = {
  label: "ANSI escape sequence",
  pattern: /\\x1b[\[\]]|\\u001b[\[\]]|\\u\{1b\}[\[\]]|\x1b[\[\]]|fromCharCode\(\s*(?:27|0x1b)\s*\)/i,
};
const FORBIDDEN_TEXT: { label: string; pattern: RegExp }[] = [
  { label: "console.", pattern: /\bconsole\./ },
  { label: "process.stdout", pattern: /process\??\.stdout|process\[["']stdout["']\]|\bBun\.stdout/ },
  { label: "process.stdin", pattern: /process\??\.stdin|process\[["']stdin["']\]|\bBun\.stdin/ },
  { label: "process.env", pattern: /process\??\.env|process\[["']env["']\]|\bBun\.env|import\.meta\.env/ },
  { label: "destructured process", pattern: /\}\s*=\s*(?:globalThis\.)?process\b(?!\.)/ },
  ANSI,
  { label: "ingatan", pattern: /ingatan/i },
  { label: ".karsa", pattern: /\.karsa/ },
];

// Extra for src/acp: no process access at all (streams and callbacks are injected by cli).
const FORBIDDEN_ACP_EXTRA: { label: string; pattern: RegExp }[] = [
  { label: "process.", pattern: /\bprocess\b\s*(?:\?\.|\.|\[)/ },
  { label: "Bun output", pattern: /\bBun\.(?:write|stdout|stderr)\b/ },
];

function normalize(path: string): string {
  return path.replace(/\\/g, "/");
}

// Returns the top-level folder under src/ ("core", "memory", ...) or undefined.
function moduleOf(path: string): string | undefined {
  const m = /^src\/([^/]+)\//.exec(path);
  return m ? m[1] : undefined;
}

/**
 * Blanks out comments in one pass that knows about strings, templates and regex literals, so
 * a `/*` inside a line comment (`// commands/*.md`) or a string cannot hide the code after it.
 */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  // Last significant character, to tell a regex literal from a division.
  let prev = "";
  const regexMayFollow = () => prev === "" || /[(,=:[!&|?{};+\-*%~^<>]/.test(prev) || /\b(?:return|typeof|case|in|of|do|else)$/.test(out.trimEnd());
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`" || (c === "/" && regexMayFollow())) {
      const start = i++;
      let inClass = false;
      while (i < source.length) {
        const d = source[i]!;
        if (d === "\\") i++;
        else if (c === "/" && d === "[") inClass = true;
        else if (c === "/" && d === "]") inClass = false;
        else if (d === c && !inClass) break;
        else if (d === "\n" && c !== "`") break;
        i++;
      }
      i++;
      out += source.slice(start, i);
      prev = c;
      continue;
    }
    out += c;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

// Collects every module specifier from import / export-from / dynamic import.
export function extractSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const found: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g, // import x from "y", import type ..., export ... from "y"
    /\bimport\s*["']([^"']+)["']/g, // import "y"
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // import("y")
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) found.push(m[1] as string);
  }
  return found;
}

// Resolves a relative specifier against the importing file. Returns a repo-relative
// path without extension, or undefined for bare package imports.
export function resolveSpecifier(fromPath: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const parts = normalize(fromPath).split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/").replace(/\.(ts|tsx|js|mjs)$/, "");
}

/** A dynamic `import(...)` or `require(...)` whose argument is not a plain string literal. */
function hasOpaqueImport(source: string): boolean {
  return /(?<![.\w])(?:import|require)\s*\(\s*(?!["'][^"']*["']\s*[,)])/.test(stripComments(source));
}

function isLlmTypes(target: string): boolean {
  return target === "src/llm/types" || target.startsWith("src/llm/types/");
}

/** The folders of `src/cli/` each folder may import, besides itself and the shared files beside them (`deps.ts`, …). */
const CLI_AREAS: Record<string, readonly string[]> = {
  ui: [],
  store: [],
  /** External engines: only the session builds them, and loads them only when one is chosen. */
  engine: [],
  session: ["store", "engine"],
  commands: ["session", "store", "ui"],
  "frontends/chat": ["session", "store", "ui", "commands"],
  "frontends/acp": ["session", "store", "ui"],
  "frontends/web": ["session", "store", "ui"],
  "frontends/telegram": ["session", "store", "ui"],
};
/** The lower folders of `src/cli/`: they take only types from the files beside them, and no memory. */
const CLI_LOW_AREAS: ReadonlySet<string> = new Set(["ui", "store"]);

/** Specifiers of imports and re-exports that carry a value (not `import type` / `export type`). */
function valueSpecifiers(source: string): string[] {
  const code = stripComments(source);
  return [...code.matchAll(/\b(?:import|export)\s+(?!type\s)[^;"'`]*?\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!);
}

/** The only files directly in `src/cli/` that may import from its folders. */
const CLI_ENTRY_FILES = ["src/cli/main.ts", "src/cli/cli.ts", "src/cli/index.ts"];

/** `src/cli/ui/tui` -> `ui`, `src/cli/frontends/web/web` -> `frontends/web`, `src/cli/deps` -> `""`. */
function cliArea(path: string): string {
  const parts = path.split("/").slice(2, -1);
  return parts.slice(0, parts[0] === "frontends" ? 2 : 1).join("/");
}

/** Why a file in `src/cli/` may not import `target` (also in `src/cli/`), if it may not. */
function cliAreaViolation(path: string, target: string): string | undefined {
  const from = cliArea(path);
  const to = cliArea(target);
  if (from !== "" && !CLI_AREAS[from]) return `src/cli/${from}/ has no import rule; add it to CLI_AREAS`;
  if (to === "" || to === from || CLI_ENTRY_FILES.includes(path)) return undefined;
  if (CLI_AREAS[from]?.includes(to)) return undefined;
  return `src/cli/${from === "" ? path.split("/").at(-1) : `${from}/`} must not import from src/cli/${to}/`;
}

function isTerminalModule(spec: string): boolean {
  return (
    spec === "tty" ||
    spec === "node:tty" ||
    spec === "readline" ||
    spec === "node:readline" ||
    spec.startsWith("readline/") ||
    spec.startsWith("node:readline/")
  );
}

export function scanSources(files: SourceFile[]): Violation[] {
  const out: Violation[] = [];
  for (const file of files) {
    const path = normalize(file.path);
    const mod = moduleOf(path);
    if (!mod) {
      if (path.startsWith("src/")) {
        out.push({ path, rule: "unknown-module", message: "files directly in src/ belong to no module; move it into one" });
      }
      continue;
    }
    const specs = extractSpecifiers(file.source);
    if (!ALLOWED_IMPORTS[mod]) {
      out.push({ path, rule: "unknown-module", message: `src/${mod}/ has no import rule; add it to ALLOWED_IMPORTS` });
    }
    if (hasOpaqueImport(file.source)) {
      out.push({ path, rule: "opaque-import", message: "import() must take a plain string literal so its target can be checked" });
    }

    // Import rules.
    const allowed = ALLOWED_IMPORTS[mod];
    if (allowed) {
      for (const spec of specs) {
        const target = resolveSpecifier(path, spec);
        if (!target) continue;
        const targetMod = moduleOf(target + "/");
        if (!targetMod) {
          // `package.json` (the version) is the only file outside src/ the program reads as a module.
          if (mod === "cli" && target === "package.json") continue;
          if (KERNEL_LOADERS.has(mod) && KERNEL_FILE.test(target)) continue;
          out.push({ path, rule: "import-boundary", message: `${mod} must not import from outside src/ (${spec})` });
          continue;
        }
        // core and review may use the plain types of the LLM layer, nothing else from it.
        if ((mod === "core" || mod === "review") && targetMod === "llm" && isLlmTypes(target)) continue;
        if (!allowed.includes(targetMod)) {
          out.push({
            path,
            rule: "import-boundary",
            message: `${mod} must not import from ${targetMod} (${spec})`,
          });
        }
        const area = mod === "cli" && targetMod === "cli" ? cliAreaViolation(path, target) : undefined;
        if (area !== undefined) out.push({ path, rule: "cli-area", message: `${area} (${spec})` });
        if (mod === "cli" && targetMod === "memory" && CLI_LOW_AREAS.has(cliArea(path))) {
          out.push({ path, rule: "cli-area", message: `src/cli/${cliArea(path)}/ must not import from src/memory/ (${spec})` });
        }
      }
    }
    if (mod === "cli" && CLI_LOW_AREAS.has(cliArea(path))) {
      for (const spec of valueSpecifiers(file.source)) {
        const target = resolveSpecifier(path, spec);
        if (target !== undefined && moduleOf(target + "/") === "cli" && cliArea(target) === "") {
          out.push({ path, rule: "cli-area", message: `src/cli/${cliArea(path)}/ may import only types from ${spec}` });
        }
      }
    }

    // Forbidden text in core and llm.
    if (mod === "core" || mod === "llm") {
      for (const { label, pattern } of FORBIDDEN_TEXT) {
        if (pattern.test(file.source)) {
          out.push({ path, rule: "forbidden-core-llm", message: `${mod} must not contain ${label}` });
        }
      }
      for (const spec of specs) {
        if (isTerminalModule(spec)) {
          out.push({ path, rule: "forbidden-core-llm", message: `${mod} must not import ${spec}` });
        }
      }
    }

    // The leaf layer is as headless as core; only the terminal-text cleaner names escape sequences.
    if (mod === "shared") {
      for (const { label, pattern } of FORBIDDEN_TEXT) {
        if (label === ANSI.label && path === "src/shared/terminal-text.ts") continue;
        if (pattern.test(file.source)) {
          out.push({ path, rule: "forbidden-shared", message: `shared must not contain ${label}` });
        }
      }
    }

    // The protocol layer is as clean as core: no terminal, no env, no process, no ingatan, no .karsa.
    if (mod === "acp") {
      for (const { label, pattern } of [...FORBIDDEN_TEXT, ...FORBIDDEN_ACP_EXTRA]) {
        if (pattern.test(file.source)) {
          out.push({ path, rule: "forbidden-acp", message: `acp must not contain ${label}` });
        }
      }
      for (const spec of specs) {
        if (isTerminalModule(spec)) out.push({ path, rule: "forbidden-acp", message: `acp must not import ${spec}` });
      }
    }

    // Memory rule: "ingatan" only in src/memory/ingatan/ and src/memory/index.ts.
    // core, llm and acp already report it under their own rule, so skip them here.
    const ingatanAllowed = path.startsWith("src/memory/ingatan/") || path === "src/memory/index.ts";
    if (!ingatanAllowed && mod !== "core" && mod !== "llm" && mod !== "acp" && mod !== "shared" && /ingatan/i.test(file.source)) {
      out.push({
        path,
        rule: "memory-rule",
        message: `"ingatan" is only allowed in src/memory/ingatan/ and src/memory/index.ts`,
      });
    }
  }
  return out;
}
