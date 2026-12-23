// Where Karsa keeps its files. Pure functions: the environment is passed in, never read here.

import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { ConfigError } from "../shared/errors";

/**
 * `KARSA_HOME` when set and not empty, else `<homedir>/.karsa`. A relative `KARSA_HOME` is refused:
 * it would be looked up in the folder Karsa is started in, which could then supply the whole config.
 */
export function resolveHome(env: Readonly<Record<string, string | undefined>>, homedir: string): string {
  const fromEnv = env.KARSA_HOME;
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    if (!isAbsolute(fromEnv)) throw new ConfigError(`KARSA_HOME must be an absolute path (got "${fromEnv}").`);
    return fromEnv;
  }
  return join(homedir, ".karsa");
}

export function configPath(home: string): string {
  return join(home, "config.toml");
}

/** `<home>/trust.json`: folders whose project instructions/skills Karsa may load. */
export function trustPath(home: string): string {
  return join(home, "trust.json");
}

export function worktreesDir(home: string): string {
  return join(home, "worktrees");
}

export function tracesDir(home: string): string {
  return join(home, "traces");
}

export function estopPath(home: string): string {
  return join(home, "estop.json");
}

export function pairingPath(home: string): string {
  return join(home, "telegram-pairing.json");
}

/** Which one-time engine notices the user has been shown. */
export function engineNoticesPath(home: string): string {
  return join(home, "engine-notices.json");
}

export function scheduleStatePath(home: string): string {
  return join(home, "schedule-state.json");
}

export function heartbeatPath(home: string): string {
  return join(home, "HEARTBEAT.md");
}

export function userAgentsDir(home: string): string {
  return join(home, "agents");
}

export function userInstructionsPath(home: string): string {
  return join(home, "AGENTS.md");
}

export function projectAgentsDir(cwd: string): string {
  return join(cwd, ".agents", "agents");
}

export function subagentsDir(dir: string): string {
  return join(dir, "subagents");
}

/** `<home>/checkpoints/<sessionId>/`: shadow-git checkpoint repos (or `<hash(worktree)>/` in F2-02). */
export function checkpointsDir(home: string): string {
  return join(home, "checkpoints");
}

/** `<home>/skills-backups/`: pre-curator skill snapshots (see `karsa skills undo`). */
export function skillsBackupsDir(home: string): string {
  return join(home, "skills-backups");
}

/** `<home>/cache/models-dev.json`: cached models.dev catalog (with its fetch time). */
export function modelRegistryCachePath(home: string): string {
  return join(home, "cache", "models-dev.json");
}

/** `<home>/cache/provider-models.json`: each configured provider's own model list, with its fetch time. */
/** `<home>/model-favorites.json`: the models starred in `/model`. */
export function modelFavoritesPath(home: string): string {
  return join(home, "model-favorites.json");
}

export function providerModelsCachePath(home: string): string {
  return join(home, "cache", "provider-models.json");
}

const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
const MAX_SLUG = 60;

/**
 * Turns a working directory into one safe folder name: a readable slug plus a short hash.
 * Deterministic; two different directories never share a name (the hash tells them apart even
 * when the slugs collide). Windows paths ignore case and slash direction, so `C:\Work\App` and
 * `c:/work/app/` give the same name. The result only holds letters, digits, `.`, `_` and `-`.
 */
export function encodeCwd(cwd: string): string {
  const windows = WINDOWS_DRIVE.test(cwd) || cwd.startsWith("\\\\");
  let canonical = cwd.replace(/\\/g, "/");
  if (windows) canonical = canonical.toLowerCase();
  canonical = canonical.length > 1 ? canonical.replace(/\/+$/, "") : canonical;
  const slug = canonical
    .replace(/[^A-Za-z0-9._]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(-MAX_SLUG)
    .replace(/^[-.]+/, "");
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 10);
  return slug === "" ? hash : `${slug}-${hash}`;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** UTC `YYYYMMDDTHHMMSS`, safe in file names. */
export function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  return (
    `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

/** `<home>/sessions/<encoded-cwd>/<timestamp>_<id>/`; holds `session.jsonl` and `outputs/`. */
export function sessionDir(home: string, cwd: string, sessionId: string, createdAtMs: number): string {
  return join(home, "sessions", encodeCwd(cwd), `${formatTimestamp(createdAtMs)}_${sessionId}`);
}

export function sessionLogPath(dir: string): string {
  return join(dir, "session.jsonl");
}

export function sessionOutputsDir(dir: string): string {
  return join(dir, "outputs");
}

/** `<home>/projects/<encoded-cwd>/permissions.json`: the "always" answers of one project. */
export function permissionsPath(home: string, cwd: string): string {
  return join(home, "projects", encodeCwd(cwd), "permissions.json");
}

/** `<home>/spend/`: the spend ledger, one file per month. */
export function spendDir(home: string): string {
  return join(home, "spend");
}

/** `<home>/spend/<YYYY-MM>.jsonl` of the local month of `ms`. */
export function spendLogPath(home: string, ms: number): string {
  const d = new Date(ms);
  return join(spendDir(home), `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}.jsonl`);
}

/** `<home>/skills/`: the user's skills, one folder per skill with a `SKILL.md`. */
export function skillsDir(home: string): string {
  return join(home, "skills");
}

/** `<project>/.agents/skills/`: skills that belong to a project (read-only for Karsa). */
export function projectSkillsDir(cwd: string): string {
  return join(cwd, ".agents", "skills");
}

/** `<project>/.agents/mcp.toml`: project-scoped MCP servers (loaded only in trusted folders). */
export function projectMcpPath(cwd: string): string {
  return join(cwd, ".agents", "mcp.toml");
}

/**
 * `<home>/mcp-cwd/`: an empty folder where MCP servers start when they must not start in the project.
 * Not `<home>` itself: Bun (and `dotenv`) would load its `.env`, which holds API keys, into a server.
 */
export function mcpNeutralDir(home: string): string {
  return join(home, "mcp-cwd");
}

/** `<home>/logs/input-debug.log`: written only with `KARSA_DEBUG_INPUT=1`; never holds what was typed. */
export function inputDebugLogPath(home: string): string {
  return join(home, "logs", "input-debug.log");
}

/** `<home>/commands/`: user markdown slash commands. */
export function commandsDir(home: string): string {
  return join(home, "commands");
}

/** `<project>/.agents/commands/`: project markdown slash commands (loaded only in trusted folders). */
export function projectCommandsDir(cwd: string): string {
  return join(cwd, ".agents", "commands");
}

/** `<session dir>/reviews/`: the logs of the background reviews of one session. */
export function reviewsDir(dir: string): string {
  return join(dir, "reviews");
}

export function reviewLogPath(dir: string, n: number): string {
  return join(reviewsDir(dir), `${n}.jsonl`);
}

/** `<home>/sessions/<encoded-cwd>/`: where every session of one working directory lives. */
export function sessionsRoot(home: string, cwd: string): string {
  return join(home, "sessions", encodeCwd(cwd));
}

const SESSION_FOLDER = /^(\d{8}T\d{6})_(.+)$/;

/** Splits a session folder name (`<timestamp>_<id>`); `undefined` when it is not one. */
export function parseSessionFolder(name: string): { stamp: string; id: string } | undefined {
  const m = SESSION_FOLDER.exec(name);
  return m ? { stamp: m[1]!, id: m[2]! } : undefined;
}

export type SessionPick = { ok: true; name: string } | { ok: false; error: string };

/**
 * Chooses a session folder from the names found in `sessionsRoot`. `last` is the newest (the UTC
 * timestamp prefix sorts the same as time; a tie falls back to the whole name); anything else must
 * be a session id (or a whole folder name) that matches exactly one folder. Pure.
 */
export function pickSessionFolder(names: readonly string[], ref: string): SessionPick {
  const sessions = names
    .map((name) => ({ name, parsed: parseSessionFolder(name) }))
    .filter((s): s is { name: string; parsed: { stamp: string; id: string } } => s.parsed !== undefined)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (sessions.length === 0) return { ok: false, error: "There are no sessions for this folder yet." };
  if (ref === "last") return { ok: true, name: sessions[sessions.length - 1]!.name };
  const hits = sessions.filter((s) => s.parsed.id === ref || s.name === ref);
  if (hits.length === 1) return { ok: true, name: hits[0]!.name };
  if (hits.length > 1) {
    return { ok: false, error: `The session id "${ref}" matches more than one session; use the folder name.` };
  }
  return { ok: false, error: `No session "${ref}" found for this folder. Use "last" for the newest one.` };
}
