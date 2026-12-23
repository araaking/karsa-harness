// The tool set of a session as a function of the session mode: base tools + memory tools + skill
// tools + extra (MCP / front-end) tools + the subagent tool, filtered by mode. Switching mode is a
// pure recomputation (`buildToolset(mode)`), not an in-place patch.

import { existsSync, statSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import {
  mcpNeutralDir,
  parseSessionFolder,
  projectCommandsDir,
  projectMcpPath,
  projectSkillsDir,
  sessionLogPath,
  sessionsRoot,
  skillsDir,
  type Config,
  type SessionModeName,
} from "../../config";
import { redactSecrets, type SecretRedactor, type Tool } from "../../core";
import type { ServerFolders } from "../../memory";
import { findProjectInstructions, findTrustRoot, projectRulesDir } from "../../prompt";
import { rankBm25, tokenize, type RankDoc } from "../../shared/bm25";
import { frameUntrusted } from "../../shared/untrusted";
import { createSkills, SKILL_MANAGE_TOOL, SKILLS_LIST_TOOL, SKILL_VIEW_TOOL, type Skills } from "../../skills";
import { isFolderTrusted } from "../../config";
import type { CliDeps } from "../deps";
import { readStoredTitle } from "../store/session-list";
import { folderNames } from "../store/session-store";

/** The tools a mode offers the model: minimal is read-only tools only. */
export function filterToolsForMode(tools: readonly Tool[], mode: SessionModeName): Tool[] {
  if (mode === "minimal") return tools.filter((t) => t.readOnly === true);
  return [...tools];
}

export interface FolderTrust {
  trusted: boolean;
  /** Git root (or cwd) the trust decision is about; see `findTrustRoot`. */
  root: string;
  /** `root`, quoted when it contains whitespace (for `karsa trust <root>` hints). */
  quotedRoot: string;
}

const isFolder = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Which project-supplied files exist in `cwd` that require folder trust before loading. */
export function inspectProjectTrustFiles(
  cwd: string,
  homedir: string = osHomedir(),
): {
  instructions: boolean;
  rules: boolean;
  skills: boolean;
  commands: boolean;
  mcp: boolean;
  any: boolean;
} {
  const instructions = findProjectInstructions(cwd, undefined, homedir) !== undefined;
  const rules = isFolder(projectRulesDir(findTrustRoot(cwd, homedir)));
  const skills = isFolder(projectSkillsDir(cwd));
  const commands = isFolder(projectCommandsDir(cwd));
  const mcp = existsSync(projectMcpPath(cwd));
  return { instructions, rules, skills, commands, mcp, any: instructions || rules || skills || commands || mcp };
}

/**
 * Folder trust: a project's own AGENTS.md, .agents/rules, skills and commands are instructions, so they are loaded
 * only from trusted folders (or with KARSA_TRUST_PROJECT=1 for this run). Warns once when
 * something would have been loaded.
 */
export function resolveFolderTrust(opts: {
  cwd: string;
  home: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  onWarning: (message: string) => void;
}): FolderTrust {
  const { cwd, home, deps, onWarning } = opts;
  const homedir = deps.homedir ?? osHomedir();
  const root = findTrustRoot(cwd, homedir);
  const quotedRoot = /\s/.test(root) ? `"${root}"` : root;
  const trusted = deps.env.KARSA_TRUST_PROJECT === "1" || isFolderTrusted(home, root, deps.platform);
  if (!trusted) {
    const found = inspectProjectTrustFiles(cwd, homedir);
    if (found.instructions || found.rules || found.skills || found.commands) {
      onWarning(
        `Project instructions/skills/commands in ${root} are not loaded because this folder is not trusted. ` +
          `Run \`karsa trust ${quotedRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
      );
    }
  }
  return { trusted, root, quotedRoot };
}

/** What `doctor` and `setup` tell a memory provider about where a server of the user's may start. */
export function serverFolders(deps: Pick<CliDeps, "cwd" | "env" | "platform" | "homedir">, home: string): ServerFolders {
  const { trusted } = resolveFolderTrust({ cwd: deps.cwd, home, deps, onWarning: () => {} });
  return { trusted, neutralDir: mcpNeutralDir(home) };
}

export interface Toolset {
  mode: SessionModeName;
  /** Every tool of the session, regardless of mode (what the permission gate knows about). */
  all: Tool[];
  /** What the model is offered in this mode. */
  offered: Tool[];
  /** What a subagent can use (no `subagent` tool of its own), before mode filtering. */
  childTools: Tool[];
  /** Skills judged against the tools of THIS mode; `undefined` when `[skills] enabled = false`. */
  skills: Skills | undefined;
}

export interface ToolsetInputs {
  config: Pick<Config, "skills">;
  home: string;
  cwd: string;
  platform?: string | undefined;
  projectTrusted: boolean;
  base: readonly Tool[];
  memoryTools: readonly Tool[];
  extraTools?: readonly Tool[];
  subagentTool?: Tool | undefined;
  /** Name of the subagent tool, to exclude from the child's tools. */
  subagentToolName: string;
  onWarning: (message: string) => void;
}

export interface ToolsetBuilder {
  buildToolset(mode: SessionModeName): Toolset;
}

export function createToolsetBuilder(inputs: ToolsetInputs): ToolsetBuilder {
  const skillWarned = new Set<string>();
  const extra = inputs.extraTools ?? [];
  const makeSkills = (mode: SessionModeName): Skills | undefined => {
    if (!inputs.config.skills.enabled) return undefined;
    const offered = filterToolsForMode(
      [...inputs.base, ...inputs.memoryTools, ...extra, ...(inputs.subagentTool ? [inputs.subagentTool] : [])],
      mode,
    );
    return createSkills({
      ...(inputs.projectTrusted ? { projectRoot: projectSkillsDir(inputs.cwd) } : {}),
      userRoot: skillsDir(inputs.home),
      ...(inputs.platform ? { platform: inputs.platform } : {}),
      availableTools: new Set([
        ...offered.map((t) => t.name),
        SKILL_VIEW_TOOL,
        SKILLS_LIST_TOOL,
        ...(mode === "minimal" ? [] : [SKILL_MANAGE_TOOL]),
      ]),
      // Every skill call looks at the folders again; say each problem once.
      onWarning: (m) => {
        if (skillWarned.has(m)) return;
        skillWarned.add(m);
        inputs.onWarning(m);
      },
    });
  };
  return {
    buildToolset(mode) {
      const skills = makeSkills(mode);
      const all = [
        ...inputs.base,
        ...inputs.memoryTools,
        ...(skills?.tools ?? []),
        ...extra,
        ...(inputs.subagentTool ? [inputs.subagentTool] : []),
      ];
      return {
        mode,
        all,
        offered: filterToolsForMode(all, mode),
        childTools: all.filter((t) => t.name !== inputs.subagentToolName),
        skills,
      };
    },
  };
}

/** One-line summary of a tool call from the tool's own `describe`; `undefined` when it has none or it throws. */
export function describeToolCall(tools: readonly Tool[], name: string, args: unknown): string | undefined {
  const tool = tools.find((t) => t.name === name);
  if (!tool?.describe) return undefined;
  try {
    return tool.describe(args).summary;
  } catch {
    return undefined;
  }
}

export const HISTORY_TOOL = "history";

const historySchema = Type.Object({
  query: Type.String({ minLength: 1, description: "Keywords to search across earlier sessions of this project." }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum number of matching sessions to return (default 5)." })),
});

export interface HistoryToolOptions {
  home: string;
  cwd: string;
  currentSessionId?: string;
  redactor?: SecretRedactor;
  injectionScan?: boolean;
  maxSessions?: number;
  maxLogBytes?: number;
  maxBodyChars?: number;
}

function extractHistoryTexts(logText: string, maxBodyChars: number): { title: string; body: string } {
  let title = "";
  const chunks: string[] = [];
  let total = 0;
  for (const rawLine of logText.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    const rec = obj as Record<string, unknown>;
    const data = typeof rec.data === "object" && rec.data !== null ? (rec.data as Record<string, unknown>) : undefined;
    if (!data) continue;
    const push = (t: string): void => {
      const clean = t.trim();
      if (clean === "" || total >= maxBodyChars) return;
      const room = maxBodyChars - total;
      const slice = clean.length > room ? clean.slice(0, room) : clean;
      chunks.push(slice);
      total += slice.length + 1;
    };
    if (rec.type === "user/message" && typeof data.text === "string") {
      if (title === "") title = data.text.replace(/\s+/g, " ").trim().slice(0, 80);
      push(data.text);
    } else if (rec.type === "assistant/message") {
      const msg = typeof data.message === "object" && data.message !== null ? (data.message as { content?: unknown }) : undefined;
      if (Array.isArray(msg?.content)) {
        for (const c of msg.content) {
          if (typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string") {
            push((c as { text: string }).text);
          }
        }
      }
    } else if (rec.type === "tool/result" && Array.isArray(data.content)) {
      for (const c of data.content) {
        if (typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string") {
          push((c as { text: string }).text);
        }
      }
    }
    if (total >= maxBodyChars && title !== "") break;
  }
  return { title, body: chunks.join("\n") };
}

function buildSnippet(body: string, qTokens: readonly string[], maxLen = 240): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const lower = flat.toLowerCase();
  let bestAt = -1;
  for (const tok of qTokens) {
    if (tok === "") continue;
    const at = lower.indexOf(tok);
    if (at !== -1 && (bestAt === -1 || at < bestAt)) bestAt = at;
  }
  if (bestAt === -1) return flat.slice(0, maxLen);
  const start = Math.max(0, bestAt - 80);
  const end = Math.min(flat.length, bestAt + maxLen - 80);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/**
 * Read-only project-scoped session history search (F2-14): ranks ONLY sessions belonging to
 * `opts.cwd` using shared BM25, redacts secrets, and frames results as untrusted external data.
 */
export function createHistoryTool(opts: HistoryToolOptions): Tool {
  const maxSessions = opts.maxSessions ?? 100;
  const maxLogBytes = opts.maxLogBytes ?? 8 * 1024 * 1024;
  const maxBodyChars = opts.maxBodyChars ?? 64 * 1024;
  const scrub = (text: string): string => redactSecrets(opts.redactor ? opts.redactor.redact(text) : text);

  return {
    name: HISTORY_TOOL,
    readOnly: true,
    concurrency: () => "shared",
    description:
      "Search earlier stored sessions of the CURRENT PROJECT ONLY using BM25 keyword ranking. " +
      "Returns redacted, untrusted excerpts (never searches other projects).",
    parameters: historySchema,
    describe(params) {
      const q = typeof (params as { query?: unknown } | null)?.query === "string" ? (params as { query: string }).query : "";
      return { action: HISTORY_TOOL, resource: "", summary: `Search project history: ${q.replace(/\s+/g, " ").trim().slice(0, 60)}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as { query?: unknown; limit?: unknown };
      const query = typeof p.query === "string" ? p.query.trim() : "";
      if (query === "") return { content: [{ type: "text", text: "history needs a non-empty query." }], isError: true };
      const limit =
        typeof p.limit === "number" && Number.isInteger(p.limit)
          ? Math.min(Math.max(p.limit, 1), 20)
          : 5;

      const root = sessionsRoot(opts.home, opts.cwd);
      const entries = (await folderNames(root))
        .map((name) => ({ name, parsed: parseSessionFolder(name) }))
        .filter((e): e is { name: string; parsed: { stamp: string; id: string } } => e.parsed !== undefined)
        .filter((e) => e.parsed.id !== opts.currentSessionId)
        .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
        .slice(0, maxSessions);

      const docs: RankDoc<{ stamp: string; body: string }>[] = [];
      for (const entry of entries) {
        if (signal?.aborted) break;
        const dir = join(root, entry.name);
        try {
          const dirStat = await lstat(dir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
          const logPath = sessionLogPath(dir);
          const logStat = await lstat(logPath);
          if (logStat.isSymbolicLink() || !logStat.isFile() || logStat.size > maxLogBytes) continue;
          const raw = await readFile(logPath, "utf8");
          const extracted = extractHistoryTexts(raw, maxBodyChars);
          const savedTitle = await readStoredTitle(dir);
          const title = savedTitle ?? extracted.title;
          if (title === "" && extracted.body === "") continue;
          docs.push({
            id: entry.parsed.id,
            title,
            body: extracted.body,
            payload: { stamp: entry.parsed.stamp, body: extracted.body },
          });
        } catch {
          // skip unreadable or incomplete session folder
        }
      }

      const hits = rankBm25(docs, query, { limit });
      if (hits.length === 0) {
        return { content: [{ type: "text", text: `No matching past sessions in this project for "${scrub(query)}".` }] };
      }
      const qTokens = tokenize(query);
      const lines = hits.map((hit, idx) => {
        const doc = docs.find((d) => d.id === hit.id)!;
        const title = scrub(doc.title || "(untitled)");
        const snippet = scrub(buildSnippet(hit.payload.body, qTokens));
        return `${idx + 1}. [${hit.id}] (${hit.payload.stamp}, score ${hit.score.toFixed(2)}) ${title}${snippet ? `\n   ${snippet}` : ""}`;
      });
      const framed = frameUntrusted("session-history", lines.join("\n\n"), { scan: opts.injectionScan === true });
      return {
        content: [{ type: "text", text: framed }],
        details: { count: hits.length, ids: hits.map((h) => h.id) },
      };
    },
  };
}
