import { copyFileSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../shared/atomic-file";
import { errnoCode, errorMessage } from "../shared/errors";

/** A rule saved by an "always" answer. These are prefix/tool allows, never wildcards. */
export type SavedRule =
  | { kind: "bash_prefix"; prefix: string }
  | { kind: "tool"; tool: string }
  /** A tool for one resource only (a web call: `web_fetch` for one host). */
  | { kind: "tool_resource"; tool: string; resource: string }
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
    case "tool_resource":
      return typeof r.tool === "string" && r.tool !== "" && typeof r.resource === "string" && r.resource !== "";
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

/**
 * JSON file `{ version: 1, rules: [...] }`. Missing file = empty; corrupt file = empty plus `onError`
 * (once per content). The file is read again for every `list` and `add`: another session may have saved
 * a rule, and a rule the user deleted must stop counting at once.
 */
export function createFileRuleStore(filePath: string, opts: { onError?: (err: Error) => void } = {}): RuleStore {
  interface Content {
    text: string | undefined;
    rules: SavedRule[];
    corrupt: boolean;
  }
  let last: Content | undefined;
  let unreadable = false;

  const report = (err: unknown): void => {
    try {
      opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    } catch {
      // a failing reporter must not break permission checks
    }
  };

  const load = (): Content => {
    let text: string | undefined;
    try {
      text = readFileSync(filePath, "utf8");
      unreadable = false;
    } catch (err) {
      if (errnoCode(err) !== "ENOENT" && !unreadable) {
        unreadable = true;
        report(err);
      }
    }
    if (last && last.text === text) return last;
    if (text === undefined) return (last = { text, rules: [], corrupt: false });
    try {
      const data: unknown = JSON.parse(text);
      const d = data as { version?: unknown; rules?: unknown };
      if (typeof data !== "object" || data === null || d.version !== 1 || !Array.isArray(d.rules)) {
        throw new Error("unexpected shape (expected { version: 1, rules: [...] })");
      }
      return (last = { text, rules: d.rules.filter(isSavedRule), corrupt: false });
    } catch (err) {
      report(new Error(`permissions file ${filePath} is corrupt and was ignored: ${errorMessage(err)}`));
      return (last = { text, rules: [], corrupt: true });
    }
  };

  return {
    list: () => load().rules,
    add(rule) {
      const { rules, corrupt } = load();
      if (rules.some((r) => sameRule(r, rule))) return;
      if (unreadable) throw new Error(`permissions file ${filePath} cannot be read, so the rule was not saved`);
      // It may be a hand edit that is not finished: the write below must not be the end of it.
      if (corrupt) copyFileSync(filePath, `${filePath}.corrupt`);
      // Owner-only (POSIX; Windows ignores the mode): the rules say what runs without asking.
      atomicWriteFileSync(filePath, `${JSON.stringify({ version: 1, rules: [...rules, rule] }, null, 2)}\n`, {
        mode: 0o600,
        forceMode: true,
        dirMode: 0o700,
      });
    },
  };
}
