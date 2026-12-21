import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A rule saved by an "always" answer. These are prefix/tool allows, never wildcards. */
export type SavedRule =
  | { kind: "bash_prefix"; prefix: string }
  | { kind: "tool"; tool: string }
  | { kind: "tool_in_cwd"; tool: string; cwd: string };

export interface RuleStore {
  list(): readonly SavedRule[];
  add(rule: SavedRule): void;
}

function sameRule(a: SavedRule, b: SavedRule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isSavedRule(x: unknown): x is SavedRule {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  switch (r.kind) {
    case "bash_prefix":
      return typeof r.prefix === "string" && r.prefix.trim() !== "";
    case "tool":
      return typeof r.tool === "string" && r.tool !== "";
    case "tool_in_cwd":
      return typeof r.tool === "string" && r.tool !== "" && typeof r.cwd === "string" && r.cwd !== "";
    default:
      return false;
  }
}

export function createMemoryRuleStore(initial: SavedRule[] = []): RuleStore {
  const rules = [...initial];
  return {
    list: () => rules,
    add(rule) {
      if (!rules.some((r) => sameRule(r, rule))) rules.push(rule);
    },
  };
}

/** JSON file `{ version: 1, rules: [...] }`. Missing file = empty; corrupt file = empty plus `onError`. */
export function createFileRuleStore(filePath: string, opts: { onError?: (err: Error) => void } = {}): RuleStore {
  let cache: SavedRule[] | undefined;

  const report = (err: unknown): void => {
    try {
      opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    } catch {
      // a failing reporter must not break permission checks
    }
  };

  const load = (): SavedRule[] => {
    if (cache) return cache;
    let text: string;
    try {
      text = readFileSync(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") report(err);
      return (cache = []);
    }
    try {
      const data: unknown = JSON.parse(text);
      const d = data as { version?: unknown; rules?: unknown };
      if (typeof data !== "object" || data === null || d.version !== 1 || !Array.isArray(d.rules)) {
        throw new Error("unexpected shape (expected { version: 1, rules: [...] })");
      }
      return (cache = d.rules.filter(isSavedRule));
    } catch (err) {
      report(new Error(`permissions file ${filePath} is corrupt and was ignored: ${(err as Error).message}`));
      return (cache = []);
    }
  };

  return {
    list: () => load(),
    add(rule) {
      const rules = load();
      if (rules.some((r) => sameRule(r, rule))) return;
      rules.push(rule);
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        // Owner-only (POSIX; Windows ignores the mode): the rules say what runs without asking.
        writeFileSync(tmp, `${JSON.stringify({ version: 1, rules }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(tmp, filePath);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    },
  };
}
