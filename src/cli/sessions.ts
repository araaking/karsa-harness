// `karsa sessions`: list earlier sessions (any project), resume one, or branch one into a new
// session that continues from a copy of its log prefix.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveHome } from "../config";
import { formatListedSession, listStoredSessions } from "./acp-store";
import { chatCommand } from "./chat";
import { CliError, type CliDeps } from "./deps";
import { branchStoredSession, loadSessionForChat, parseBranchAt } from "./session-store";

export const SESSIONS_HELP = `Usage: karsa sessions [options]

Lists earlier sessions, newest first. With --resume or --branch it drops you into the chat.

Options:
      --cwd <path>    Only sessions of this folder (default: every project)
      --limit <n>     How many to list (default 20)
      --resume <ref>  Continue a session in the chat: an id or "last", searched in this
                      folder first, then in every project (a path works too)
      --branch <ref>  Start a new session from a copy of that session's log, then chat in the
                      branch; the original is untouched
      --at <seq>      With --branch: copy entries up to this seq instead of the whole log
      --model <id>    (with --resume/--branch) model for the chat
      --mode <m>      (with --resume/--branch) minimal, standard or parallel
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
  model: { type: "string" },
  mode: { type: "string" },
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export async function sessionsCommand(args: string[], deps: CliDeps): Promise<number> {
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

  if (values.resume !== undefined && values.branch !== undefined) {
    throw new CliError("Give either --resume or --branch, not both.", 2);
  }
  if (values.resume !== undefined) {
    return chatCommand(["--resume", values.resume, ...forward], deps);
  }
  if (values.branch !== undefined) {
    const source = await loadSessionForChat(home, deps.cwd, values.branch, { repair: false }); // branching never rewrites the parent log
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
    return chatCommand(["--resume", branched.replay.header.id, ...forward], deps);
  }
  if (values.at !== undefined) throw new CliError("--at only makes sense together with --branch.", 2);

  let limit = 20;
  if (values.limit !== undefined) {
    const n = Number(values.limit);
    if (!Number.isInteger(n) || n < 1) throw new CliError(`--limit must be a whole number >= 1 (got "${values.limit}").`, 2);
    limit = Math.min(n, 500);
  }
  const dir = values.cwd !== undefined ? (isAbsolute(values.cwd) ? values.cwd : resolve(deps.cwd, values.cwd)) : undefined;
  const page = await listStoredSessions(home, { ...(dir !== undefined ? { cwd: dir } : {}), offset: 0, limit });
  if (page.sessions.length === 0) {
    out(dir !== undefined ? `No sessions for ${dir} yet.` : "No sessions yet.");
    return 0;
  }
  for (const s of page.sessions) out(formatListedSession(s));
  if (page.hasMore) out("... more (raise --limit to see them)");
  return 0;
}
