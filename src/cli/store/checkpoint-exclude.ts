// Exclude lists and gitignore handling for shadow-git checkpoint repositories.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { findGitRoot } from "../../prompt";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { gitignorePatterns } from "../../shared/gitignore";
import { CheckpointGuardError, type CheckpointStore } from "./checkpoint-types";

/**
 * Secret-looking files never enter the shadow repo (it lives under the Karsa home and is not
 * covered by the permission layer). These patterns keep the common names out of every git listing;
 * whatever else `isSecretPath` catches (other letter cases, `*.secret`) is excluded by exact path
 * during the scan. The `!` lines re-allow the harmless `.env.example` family.
 */
const SECRET_EXCLUDES = [
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.dist",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".credentials.json",
  "credentials",
  "credentials.*",
  "secrets.*",
];

/** `info/attributes` outranks every `.gitattributes`: no line-ending conversion and no filter ever applies. */
export const CHECKPOINT_ATTRIBUTES = "* -text -eol -filter -ident -working-tree-encoding\n";

function ancestorGitignores(cwd: string): string[] {
  const root = findGitRoot(cwd);
  if (root === undefined || resolve(root) === resolve(cwd)) return [];
  const patterns: string[] = [];
  let cur = dirname(resolve(cwd));
  const stop = dirname(resolve(root));
  while (cur !== stop) {
    const gi = join(cur, ".gitignore");
    if (existsSync(gi)) {
      try {
        // Root/parent unanchored patterns apply inside child cwds as well.
        for (const p of gitignorePatterns(readFileSync(gi, "utf8"))) if (!p.anchored) patterns.push(p.line);
      } catch {
        // best effort
      }
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return patterns;
}

/** A literal path as an anchored gitignore pattern; `undefined` when gitignore syntax cannot express it. */
function excludePattern(path: string): string | undefined {
  if (/[\r\n]/.test(path)) return undefined;
  return `/${path.replace(/[\\*?[\]]/g, "\\$&").replace(/ (?= *$)/g, "\\ ")}`;
}

function exactExcludeLines(store: CheckpointStore): string[] {
  const exact = [
    ...[...store.nested].map((dir) => [dir, "/"] as const),
    ...[...store.secrets].map((f) => [f, ""] as const),
    ...[...store.oversized].map((f) => [f, ""] as const),
  ];
  const lines: string[] = [];
  for (const [path, suffix] of exact) {
    const pattern = excludePattern(path);
    if (pattern === undefined) {
      store.disabled = "a nested repository or secret file has a line break in its name; checkpoints are disabled for the rest of this session";
      throw new CheckpointGuardError(store.disabled);
    }
    lines.push(pattern + suffix);
  }
  return lines;
}

export function writeExclude(store: CheckpointStore): void {
  const lines = [".git", ...SECRET_EXCLUDES, ...ancestorGitignores(store.cwd)];
  if (store.legacy) lines.push(...exactExcludeLines(store));
  const file = join(store.gitDir, "info", "exclude");
  const text = `${lines.join("\n")}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  atomicWriteFileSync(file, text, { mode: 0o600 });
}

export function writeSessionExcludeFile(store: CheckpointStore, excludesFile: string): void {
  const lines = exactExcludeLines(store);
  atomicWriteFileSync(excludesFile, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
}
