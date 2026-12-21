// Markdown slash commands (`<home>/commands/*.md` and trusted `<cwd>/.agents/commands/*.md`).
// Pure frontmatter + deterministic placeholder expansion: no shell interpolation (`!bash`).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseFrontmatter } from "../shared/frontmatter";

export const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const MAX_COMMAND_CHARS = 20_000;

export interface CommandDef {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: "user" | "project";
}

function readCommandDir(dir: string, source: "user" | "project", warnings: string[]): CommandDef[] {
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) return [];
    names = readdirSync(dir).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    warnings.push(`could not read commands folder ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
  const out: CommandDef[] = [];
  for (const file of names) {
    if (extname(file).toLowerCase() !== ".md") continue;
    const stem = basename(file, extname(file));
    if (!COMMAND_NAME_PATTERN.test(stem)) {
      warnings.push(`command file "${file}" in ${dir} skipped: name must match ${COMMAND_NAME_PATTERN.source}`);
      continue;
    }
    const full = join(dir, file);
    let raw: string;
    try {
      const s = statSync(full);
      if (!s.isFile()) continue;
      if (s.size > MAX_COMMAND_CHARS * 4) {
        warnings.push(`command "${stem}" in ${dir} skipped: file exceeds ${MAX_COMMAND_CHARS} characters`);
        continue;
      }
      raw = readFileSync(full, "utf8");
    } catch (e) {
      warnings.push(`could not read command "${stem}" in ${dir}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (raw.length > MAX_COMMAND_CHARS) {
      warnings.push(`command "${stem}" in ${dir} skipped: file exceeds ${MAX_COMMAND_CHARS} characters`);
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const meta = parsed?.meta ?? {};
    const body = (parsed ? parsed.body : raw).trim();
    if (body === "") {
      warnings.push(`command "${stem}" in ${dir} skipped: body is empty`);
      continue;
    }
    const descRaw = meta.description?.trim();
    const firstLine = body.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? stem;
    const description = (descRaw && descRaw !== "" ? descRaw : firstLine).slice(0, 120);
    const hint = (meta["argument-hint"] ?? meta.argumentHint)?.trim();
    out.push({
      name: stem,
      description,
      ...(hint ? { argumentHint: hint } : {}),
      body,
      source,
    });
  }
  return out;
}

/** Loads user commands and (when provided — caller enforces trust) project commands. */
export function loadCommands(dirs: { user?: string; project?: string }): { defs: CommandDef[]; warnings: string[] } {
  const warnings: string[] = [];
  const byName = new Map<string, CommandDef>();
  if (dirs.user) for (const d of readCommandDir(dirs.user, "user", warnings)) byName.set(d.name, d);
  if (dirs.project) for (const d of readCommandDir(dirs.project, "project", warnings)) byName.set(d.name, d);
  const defs = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { defs, warnings };
}

function splitArgs(args: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | undefined;
  let inToken = false;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) out.push(cur);
  return out;
}

const PLACEHOLDER_RE = /\$(?:ARGUMENTS|([1-9])|\{@\})/g;

/**
 * Expands `$ARGUMENTS`, `${@}`, and `$1`..`$9` in a single pass so substituted values are never
 * re-expanded. Shell interpolation (`!bash`) is intentionally not supported.
 */
export function expandCommand(def: CommandDef, args: string): string {
  const trimmed = args.trim();
  const tokens = splitArgs(trimmed);
  return def.body.replace(PLACEHOLDER_RE, (match, digit?: string) => {
    if (match === "$ARGUMENTS" || match === "${@}") return trimmed;
    if (digit !== undefined) return tokens[Number(digit) - 1] ?? "";
    return match;
  });
}
