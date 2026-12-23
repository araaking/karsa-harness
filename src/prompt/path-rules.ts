// Path-scoped project rules (`.agents/rules/*.md`): a rule costs no tokens until `read`, `write` or
// `edit` touches a file that matches its `paths:` globs, then it is appended to that tool result once.

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSecretPath, realExistingSync } from "../core";
import type { StreamRuleSpec } from "../core/repetition";
import type { Hooks } from "../core/hooks";
import { errnoCode, errorMessage } from "../shared/errors";
import { parseFrontmatter } from "../shared/frontmatter";
import { compileGlob, type Matcher } from "../shared/glob";

export const projectRulesDir = (root: string): string => join(root, ".agents", "rules");

const MAX_RULE_FILES = 50;
const MAX_RULE_CHARS = 8_000;
const MAX_RESULT_CHARS = 12_000;
/** Enough bytes for `MAX_RULE_CHARS` characters of any script; more is never read. */
const MAX_RULE_BYTES = 4 * MAX_RULE_CHARS;
const MAX_HEADER_CHARS = 200;
const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

export interface PathRulesOptions {
  /** Project root (git root, else cwd): holds `.agents/rules`, and the globs are relative to it. */
  root: string;
  /** What relative tool paths are resolved against. Default: `root`. */
  cwd?: string;
  /** Must be `true` for any rule to load (the same trust as `AGENTS.md`). */
  trusted: boolean;
  onWarning: (message: string) => void;
}

export interface PathRules {
  afterToolCall: NonNullable<Hooks["afterToolCall"]>;
  /** Stream rules declared via `stream:` frontmatter (trusted folders only, F2-15). */
  streamRules(): StreamRuleSpec[];
  /** Forgets what was shown: call when a compaction dropped older messages. */
  reset(): void;
  /** The same rules with nothing shown yet, for an agent with its own history (a subagent). */
  fork(): PathRules;
}

interface PathRule {
  matchers: Matcher[];
  block: string;
  stream?: StreamRuleSpec;
}

/** `a, b`, a block list (already joined with commas) or `[a, b]`; commas inside `{}` belong to the glob. */
function globList(value: string): string[] {
  let list = value.trim();
  let depth = 0;
  let close = 0;
  for (; close < list.length; close++) {
    if (list[close] === "[") depth++;
    else if (list[close] === "]" && --depth === 0) break;
  }
  if (list.startsWith("[") && close === list.length - 1) list = list.slice(1, -1);
  const out: string[] = [];
  let braces = 0;
  let start = 0;
  for (let i = 0; i <= list.length; i++) {
    if (list[i] === "{") braces++;
    else if (list[i] === "}") braces--;
    else if (i === list.length || (list[i] === "," && braces <= 0)) {
      const item = list.slice(start, i).trim().replace(/^["']|["']$/g, "").replace(/^(?:\.?\/)+/, "");
      if (item !== "") out.push(item);
      start = i + 1;
    }
  }
  return out;
}

function isInside(rel: string): boolean {
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function readPrefix(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_RULE_BYTES + 1);
    let length = 0;
    let read = 0;
    do {
      read = readSync(fd, buffer, length, buffer.length - length, null);
      length += read;
    } while (read > 0 && length < buffer.length);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

function loadRule(root: string, name: string, onWarning: (message: string) => void): PathRule | undefined {
  const shown = `.agents/rules/${name.replace(/["<>\x00-\x1f\x7f-\x9f]/g, "_")}`;
  const refuse = (why: string) => void onWarning(`project rule ${shown} was ignored: ${why}.`);
  const path = join(projectRulesDir(root), name);
  const real = realExistingSync(path);
  if (real === undefined || !isInside(relative(root, real))) return refuse("it points outside the project");
  if (isSecretPath(path) || isSecretPath(real)) return refuse("it looks like a secret file");
  if (!statSync(real).isFile()) return refuse("it is not a file");
  let text = readPrefix(real);
  let note = "";
  if (text.length > MAX_RULE_CHARS) {
    const newline = text.lastIndexOf("\n", MAX_RULE_CHARS);
    text = text.slice(0, newline > 0 ? newline : MAX_RULE_CHARS);
    note = `\n[cut: this rule is longer than ${MAX_RULE_CHARS} characters; read ${shown} for the rest]`;
    onWarning(`project rule ${shown} is longer than ${MAX_RULE_CHARS} characters and was cut.`);
  }
  const front = parseFrontmatter(text);
  const globs = globList(front?.meta.paths ?? "");
  const streamPattern = front?.meta.stream?.trim();
  if (!front || (globs.length === 0 && !streamPattern)) return refuse("it has no `paths:` or `stream:` in its frontmatter");
  const description = front.meta.description?.slice(0, MAX_HEADER_CHARS);
  const body = front.body.trim();
  const inner = [
    `Project instructions of this trusted folder, for files matching ${(globs.join(", ") || "stream").slice(0, MAX_HEADER_CHARS)}.`,
    ...(description ? [description] : []),
    `${body}${note}`,
  ].join("\n");
  // The text comes from the repository: it must not be able to close its own tag.
  const safe = inner.replace(/<(?=\s*\/\s*project_rule)/gi, "&lt;");
  const scopeRaw = front.meta.scope?.trim();
  const scope: "args" | "text" = scopeRaw === "text" ? "text" : "args";
  const interrupt = front.meta.interrupt?.trim() === "true";
  const stream: StreamRuleSpec | undefined = streamPattern
    ? { id: shown, pattern: streamPattern, scope, interrupt, message: `[project rule ${shown}]: ${body.slice(0, 600)}` }
    : undefined;
  return {
    matchers: globs.map(compileGlob),
    block: `<project_rule path="${shown}">\n${safe}\n</project_rule>`,
    ...(stream ? { stream } : {}),
  };
}

function loadRules(root: string, onWarning: (message: string) => void): PathRule[] {
  let names: string[];
  try {
    names = readdirSync(projectRulesDir(root))
      .filter((n) => n.toLowerCase().endsWith(".md"))
      .sort();
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") onWarning(`cannot read .agents/rules: ${errorMessage(e)}`);
    return [];
  }
  if (names.length > MAX_RULE_FILES) {
    onWarning(`.agents/rules has ${names.length} rule files; only the first ${MAX_RULE_FILES} are used.`);
  }
  const rules: PathRule[] = [];
  for (const name of names.slice(0, MAX_RULE_FILES)) {
    try {
      const rule = loadRule(root, name, onWarning);
      if (rule) rules.push(rule);
    } catch (e) {
      onWarning(`cannot read a project rule: ${errorMessage(e)}`);
    }
  }
  return rules;
}

export function createPathRules({ root, cwd = root, trusted, onWarning }: PathRulesOptions): PathRules {
  let loaded: { root: string; rules: PathRule[] } | undefined;
  const load = () => {
    if (!loaded) {
      const real = realExistingSync(root) ?? root;
      loaded = { root: real, rules: loadRules(real, onWarning) };
    }
    return loaded;
  };

  const create = (): PathRules => {
    const shown = new Set<PathRule>();
    return {
      async afterToolCall(call, result) {
        if (!trusted || !FILE_TOOLS.has(call.name)) return result;
        const path = (call.args as { path?: unknown } | null)?.path;
        if (typeof path !== "string") return result;
        const { root: base, rules } = load();
        if (rules.length === 0) return result;
        const real = realExistingSync(resolve(cwd, path));
        if (real === undefined) return result;
        const rel = relative(base, real);
        if (!isInside(rel)) return result;
        const target = rel.split(sep).join("/");
        const added: string[] = [];
        let used = 0;
        for (const rule of rules) {
          if (shown.has(rule) || used + rule.block.length > MAX_RESULT_CHARS) continue;
          if (!rule.matchers.some((matches) => matches(target))) continue;
          shown.add(rule);
          used += rule.block.length;
          added.push(rule.block);
        }
        if (added.length === 0) return result;
        return { ...result, content: [...result.content, ...added.map((text) => ({ type: "text" as const, text: `\n${text}` }))] };
      },
      streamRules: () => {
        if (!trusted) return [];
        return load().rules.flatMap((r) => (r.stream ? [r.stream] : []));
      },
      reset: () => shown.clear(),
      fork: create,
    };
  };
  return create();
}
