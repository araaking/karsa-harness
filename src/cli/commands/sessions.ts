// `karsa sessions`: list earlier sessions (any project), search session logs, resume one, or
// branch one into a new session that continues from a copy of its log prefix.

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { parseSessionFolder, resolveHome, sessionLogPath, sessionsRoot } from "../../config";
import { stripTerminalControls } from "../../shared/terminal-text";
import { parseAgeSpec, pruneSessions } from "../store/session-retention";
import { formatListedSession, listStoredSessions } from "../store/session-list";
import { CliError, type CliDeps } from "../deps";
import { branchStoredSession, loadSessionForChat, parseBranchAt } from "../store/session-store";

export const SESSIONS_HELP = `Usage: karsa sessions [options]
       karsa sessions prune --older-than <age> [--dry-run]

Lists earlier sessions, newest first. With --resume or --branch it drops you into the chat.

Options:
      --cwd <path>    Only sessions of this folder (default: every project)
      --limit <n>     How many to list (default 20)
      --resume <ref>  Continue a session in the chat: an id or "last", searched in this
                      folder first, then in every project (a path works too)
      --branch <ref>  Start a new session from a copy of that session's log, then chat in the
                      branch; the original is untouched
      --at <seq>      With --branch: copy entries up to this seq instead of the whole log
      --search <text> Search session contents for words; ranked by hit count, with a snippet
      --model <id>    (with --resume/--branch) model for the chat
      --mode <m>      (with --resume/--branch) minimal, standard, parallel or a [modes.<name>]
      --allow <x>     (with --resume/--branch) allow a tool or bash prefix, repeatable
      --allow-all     (with --resume/--branch) allow everything except irreversible tools
  -h, --help          Show this help
`;

const SESSIONS_OPTIONS = {
  cwd: { type: "string" },
  limit: { type: "string" },
  resume: { type: "string" },
  branch: { type: "string" },
  at: { type: "string" },
  search: { type: "string" },
  model: { type: "string" },
  mode: { type: "string" },
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const MAX_SEARCH_LOG_BYTES = 50 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export interface SessionSearchHit {
  sessionId: string;
  cwd: string;
  updatedAt: string;
  score: number;
  snippet: string;
}

/** Texts worth searching in one log entry (user words, assistant text, tool results). */
function entryTexts(entry: { type: string; data: unknown }): string[] {
  const d = entry.data;
  if (typeof d !== "object" || d === null) return [];
  const rec = d as Record<string, unknown>;
  const texts: string[] = [];
  const pushContent = (content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const c of content) {
      if (typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text") {
        const t = (c as { text?: unknown }).text;
        if (typeof t === "string") texts.push(t);
      }
    }
  };
  if (entry.type === "user/message" && typeof rec.text === "string") texts.push(rec.text);
  if (entry.type === "assistant/message") pushContent((rec.message as { content?: unknown } | undefined)?.content);
  if (entry.type === "tool/result") pushContent(rec.content);
  return texts;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count++;
    from = i + needle.length;
  }
}

function makeSnippet(texts: string[], terms: string[]): string {
  let best = "";
  let bestScore = 0;
  for (const t of texts) {
    const lower = t.toLowerCase();
    let distinct = 0;
    let count = 0;
    for (const term of terms) {
      const n = countOccurrences(lower, term);
      if (n > 0) {
        distinct++;
        count += n;
      }
    }
    const score = distinct * 1000 + count;
    if (score > bestScore) {
      bestScore = score;
      best = t;
    }
  }
  const flat = stripTerminalControls(best).replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return flat.slice(0, 160);
  const start = Math.max(0, at - 70);
  const end = Math.min(flat.length, at + 90);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

async function scanLogForTerms(
  logPath: string,
  terms: string[],
): Promise<{ sessionId: string; cwd: string; score: number; distinctHits: number; snippet: string } | undefined> {
  const rl = createInterface({
    input: createReadStream(logPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let totalHits = 0;
  const matchedTerms = new Set<string>();
  let bestText = "";
  let bestLineScore = 0;

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (line === "") continue;
      if (sessionId !== undefined) {
        // Quick skip before JSON.parse for lines that cannot carry searchable text or are giant blobs.
        if (
          !line.includes('"user/message"') &&
          !line.includes('"assistant/message"') &&
          !line.includes('"tool/result"')
        ) {
          continue;
        }
        if (line.length > MAX_LINE_BYTES) continue;
      }
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // tolerate corrupt individual lines instead of dropping the whole session
      }
      if (typeof obj !== "object" || obj === null) continue;
      const rec = obj as Record<string, unknown>;
      if (rec.type === "session" && typeof rec.id === "string" && typeof rec.cwd === "string") {
        sessionId = rec.id;
        cwd = rec.cwd;
        continue;
      }
      if (typeof rec.type !== "string") continue;
      const texts = entryTexts({ type: rec.type, data: rec.data });
      for (const t of texts) {
        const lower = t.toLowerCase();
        let lineDistinct = 0;
        let lineCount = 0;
        for (const term of terms) {
          const n = countOccurrences(lower, term);
          if (n > 0) {
            matchedTerms.add(term);
            totalHits += n;
            lineDistinct++;
            lineCount += n;
          }
        }
        const lineScore = lineDistinct * 1000 + lineCount;
        if (lineScore > bestLineScore) {
          bestLineScore = lineScore;
          bestText = t;
        }
      }
    }
  } finally {
    rl.close();
  }

  if (sessionId === undefined || cwd === undefined || totalHits === 0) return undefined;
  return {
    sessionId,
    cwd,
    score: totalHits,
    distinctHits: matchedTerms.size,
    snippet: makeSnippet([bestText], terms),
  };
}

/** What a search covered, so "no match" is never silently "not looked at". */
export interface SearchCoverage {
  /** Session logs actually scanned. */
  searched: number;
  /** Session logs found (scanned + skipped). */
  total: number;
  /** Logs skipped because they are larger than `maxLogBytes`. */
  skippedLarge: number;
  /** Older logs not scanned because only the newest `maxScan` are. */
  skippedBeyondLimit: number;
  maxLogBytes: number;
  maxScan: number;
}

/** Default number of newest sessions a search scans; a `--cwd` search scans more (it is already narrow). */
export const DEFAULT_SEARCH_SCAN = 200;
export const NARROW_SEARCH_SCAN = 1000;

/**
 * Streaming full-text search across stored session logs: deduplicated query words are scored by
 * distinct term coverage first and total hit count second over user/assistant/tool texts.
 */
export async function searchStoredSessionsDetailed(
  home: string,
  query: string,
  opts: { cwd?: string; limit?: number; maxScan?: number; maxLogBytes?: number } = {},
): Promise<{ hits: SessionSearchHit[]; coverage: SearchCoverage }> {
  const maxLogBytes = opts.maxLogBytes ?? MAX_SEARCH_LOG_BYTES;
  const maxScan = opts.maxScan ?? (opts.cwd !== undefined ? NARROW_SEARCH_SCAN : DEFAULT_SEARCH_SCAN);
  const coverage: SearchCoverage = { searched: 0, total: 0, skippedLarge: 0, skippedBeyondLimit: 0, maxLogBytes, maxScan };
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter((t) => t !== ""))];
  if (terms.length === 0) return { hits: [], coverage };
  const roots =
    opts.cwd !== undefined
      ? [sessionsRoot(home, opts.cwd)]
      : await readdir(join(home, "sessions"))
          .catch(() => [])
          .then((names) => names.map((n) => join(home, "sessions", n)));
  const found: { dir: string; id: string; mtimeMs: number; size: number }[] = [];
  for (const root of roots) {
    for (const name of await readdir(root).catch(() => [])) {
      const parsed = parseSessionFolder(name);
      if (!parsed) continue;
      const dir = join(root, name);
      try {
        const info = await stat(sessionLogPath(dir));
        coverage.total++;
        if (info.size <= maxLogBytes) {
          found.push({ dir, id: parsed.id, mtimeMs: info.mtimeMs, size: info.size });
        } else {
          coverage.skippedLarge++;
        }
      } catch {
        // not a session folder
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const hits: (SessionSearchHit & { distinctHits: number })[] = [];
  coverage.skippedBeyondLimit = Math.max(0, found.length - maxScan);
  for (const f of found.slice(0, maxScan)) {
    coverage.searched++;
    const res = await scanLogForTerms(sessionLogPath(f.dir), terms).catch(() => undefined);
    if (!res) continue;
    hits.push({
      sessionId: res.sessionId,
      cwd: res.cwd,
      updatedAt: new Date(f.mtimeMs).toISOString(),
      score: res.score,
      distinctHits: res.distinctHits,
      snippet: res.snippet,
    });
  }
  hits.sort(
    (a, b) =>
      b.distinctHits - a.distinctHits ||
      b.score - a.score ||
      (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0),
  );
  return { hits: hits.slice(0, opts.limit ?? 20).map(({ distinctHits: _d, ...rest }) => rest), coverage };
}

/** One line for stderr when a search did not cover every stored session; `undefined` when it did. */
export function describeCoverage(c: SearchCoverage): string | undefined {
  if (c.skippedLarge === 0 && c.skippedBeyondLimit === 0) return undefined;
  const parts: string[] = [];
  if (c.skippedLarge > 0) {
    parts.push(`${c.skippedLarge} log${c.skippedLarge === 1 ? "" : "s"} larger than ${Math.round(c.maxLogBytes / (1024 * 1024))} MB`);
  }
  if (c.skippedBeyondLimit > 0) {
    parts.push(`${c.skippedBeyondLimit} older than the newest ${c.maxScan}`);
  }
  return `searched ${c.searched} of ${c.total} sessions (skipped ${parts.join(", ")}); narrow the search with --cwd to cover more`;
}

/** `startChat` opens the chat for `--resume` and `--branch`; the router passes it (commands do not import front ends). */
export async function sessionsCommand(
  args: string[],
  deps: CliDeps,
  startChat: (args: string[], deps: CliDeps) => Promise<number>,
): Promise<number> {
  if (args[0] === "prune") {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        "older-than": { type: "string" },
        "dry-run": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });
    if (values.help) {
      deps.stdout.write(SESSIONS_HELP);
      return 0;
    }
    const ageSpec = values["older-than"] ?? "";
    const olderThanMs = parseAgeSpec(ageSpec);
    if (olderThanMs === undefined) {
      throw new CliError('Usage: karsa sessions prune --older-than <Nd|Nh|Nm> [--dry-run]', 2);
    }
    const home = resolveHome(deps.env, deps.homedir ?? homedir());
    const res = pruneSessions({ home, olderThanMs, dryRun: values["dry-run"] === true, nowMs: deps.now() });
    const mb = (res.bytes / (1024 * 1024)).toFixed(2);
    const verb = values["dry-run"] ? "Would remove" : "Removed";
    deps.stdout.write(
      `${verb} ${values["dry-run"] ? res.candidates.length : res.removed} session(s) (${mb} MiB)` +
        (res.skippedLocked > 0 ? `; skipped ${res.skippedLocked} active/locked` : "") +
        ".\n",
    );
    return 0;
  }
  const { values } = parseArgs({ args, options: SESSIONS_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(SESSIONS_HELP);
    return 0;
  }
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const out = (s: string) => void deps.stdout.write(`${s}\n`);

  const forward: string[] = [];
  if (values.model !== undefined) forward.push("--model", values.model);
  if (values.mode !== undefined) forward.push("--mode", values.mode);
  for (const a of values.allow ?? []) forward.push("--allow", a);
  if (values["allow-all"] === true) forward.push("--allow-all");

  if (values.search !== undefined && (values.resume !== undefined || values.branch !== undefined)) {
    throw new CliError("--search cannot be combined with --resume or --branch.", 2);
  }
  if (values.resume !== undefined && values.branch !== undefined) {
    throw new CliError("Give either --resume or --branch, not both.", 2);
  }
  if (values.resume === undefined && values.branch === undefined && forward.length > 0) {
    throw new CliError("--model, --mode, --allow and --allow-all only apply together with --resume or --branch.", 2);
  }
  if (values.resume !== undefined) {
    return startChat(["--resume", values.resume, ...forward], deps);
  }
  if (values.branch !== undefined) {
    const source = await loadSessionForChat(home, deps.cwd, values.branch, out);
    const atSeq = parseBranchAt(values.at, source.replay.lastSeq);
    const branched = await branchStoredSession(home, source, {
      newId: deps.newSessionId?.() ?? randomUUID().slice(0, 8),
      nowMs: deps.now(),
      ...(atSeq !== undefined ? { atSeq } : {}),
    });
    out(
      `Branched ${source.replay.header.id} -> ${branched.replay.header.id} ` +
        `(copied up to seq ${branched.replay.header.branchFromSeq ?? 0}; log: ${branched.logPath})`,
    );
    return startChat(["--resume", branched.replay.header.id, ...forward], deps);
  }
  if (values.at !== undefined) throw new CliError("--at only makes sense together with --branch.", 2);

  let limit = 20;
  if (values.limit !== undefined) {
    const n = Number(values.limit);
    if (!Number.isInteger(n) || n < 1) throw new CliError(`--limit must be a whole number >= 1 (got "${values.limit}").`, 2);
    limit = Math.min(n, 500);
  }
  const dir = values.cwd !== undefined ? (isAbsolute(values.cwd) ? values.cwd : resolve(deps.cwd, values.cwd)) : undefined;
  if (values.search !== undefined) {
    if (values.search.trim() === "") throw new CliError("--search needs a non-empty query.", 2);
    const { hits, coverage } = await searchStoredSessionsDetailed(home, values.search, {
      ...(dir !== undefined ? { cwd: dir } : {}),
      limit,
    });
    const note = describeCoverage(coverage);
    if (note !== undefined) void deps.stderr.write(`${note}\n`);
    if (hits.length === 0) out(`No sessions match "${values.search}".`);
    for (const h of hits) {
      out(stripTerminalControls(`${h.sessionId}  ${h.updatedAt}  ${h.cwd}  (${h.score} hit${h.score === 1 ? "" : "s"})`));
      out(`  ${h.snippet}`);
    }
    return 0;
  }
  const page = await listStoredSessions(home, { ...(dir !== undefined ? { cwd: dir } : {}), offset: 0, limit });
  if (page.sessions.length === 0) {
    out(dir !== undefined ? `No sessions for ${dir} yet.` : "No sessions yet.");
    return 0;
  }
  for (const s of page.sessions) out(stripTerminalControls(formatListedSession(s)));
  if (page.hasMore) out("... more (raise --limit to see them)");
  return 0;
}
