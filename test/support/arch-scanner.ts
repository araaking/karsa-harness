// Pure architecture scanner. Takes {path, source} pairs (paths relative to the
// repo root with forward slashes, e.g. "src/core/loop.ts") and returns violations.

export interface SourceFile {
  path: string;
  source: string;
}

export type Rule = "import-boundary" | "forbidden-core-llm" | "memory-rule";

export interface Violation {
  path: string;
  rule: Rule;
  message: string;
}

const ALLOWED_IMPORTS: Record<string, string[]> = {
  core: ["core"],
  llm: ["llm"],
  config: ["config"],
  tools: ["tools", "core", "config"],
  permissions: ["permissions", "core", "config"],
  memory: ["memory", "core", "config"],
  prompt: ["prompt", "core", "config"],
  cli: ["cli", "core", "llm", "tools", "permissions", "memory", "config", "prompt"],
};

// Forbidden text inside src/core and src/llm. Matched against the raw source.
const FORBIDDEN_TEXT: { label: string; pattern: RegExp }[] = [
  { label: "console.", pattern: /\bconsole\./ },
  { label: "process.stdout", pattern: /process\.stdout/ },
  { label: "process.stdin", pattern: /process\.stdin/ },
  { label: "process.env", pattern: /process\.env/ },
  { label: "ANSI escape sequence", pattern: /\\x1b\[|\\u001b\[|\x1b\[/i },
  { label: "ingatan", pattern: /ingatan/i },
  { label: ".karsa", pattern: /\.karsa/ },
];

function normalize(path: string): string {
  return path.replace(/\\/g, "/");
}

// Returns the top-level folder under src/ ("core", "memory", ...) or undefined.
function moduleOf(path: string): string | undefined {
  const m = /^src\/([^/]+)\//.exec(path);
  return m ? m[1] : undefined;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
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

function isLlmTypes(target: string): boolean {
  return target === "src/llm/types" || target.startsWith("src/llm/types/");
}

function isReadline(spec: string): boolean {
  return (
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
    if (!mod) continue;
    const specs = extractSpecifiers(file.source);

    // Import rules.
    const allowed = ALLOWED_IMPORTS[mod];
    if (allowed) {
      for (const spec of specs) {
        const target = resolveSpecifier(path, spec);
        if (!target) continue;
        const targetMod = moduleOf(target + "/");
        if (!targetMod) continue; // resolves outside src/
        if (mod === "core" && targetMod === "llm" && isLlmTypes(target)) continue;
        if (!allowed.includes(targetMod)) {
          out.push({
            path,
            rule: "import-boundary",
            message: `${mod} must not import from ${targetMod} (${spec})`,
          });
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
        if (isReadline(spec)) {
          out.push({ path, rule: "forbidden-core-llm", message: `${mod} must not import ${spec}` });
        }
      }
    }

    // Memory rule: "ingatan" only in src/memory/ingatan/ and src/memory/index.ts.
    // core and llm already report it under their own rule, so skip them here.
    const ingatanAllowed = path.startsWith("src/memory/ingatan/") || path === "src/memory/index.ts";
    if (!ingatanAllowed && mod !== "core" && mod !== "llm" && /ingatan/i.test(file.source)) {
      out.push({
        path,
        rule: "memory-rule",
        message: `"ingatan" is only allowed in src/memory/ingatan/ and src/memory/index.ts`,
      });
    }
  }
  return out;
}
