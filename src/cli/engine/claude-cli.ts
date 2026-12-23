// The "claude-cli" driver: the user's own, unmodified `claude -p` with stream-json input and output.
// Karsa only ADDS its MCP server and the permission prompt tool; Claude's tools, CLAUDE.md, settings
// and MCP servers stay on. Karsa never reads Claude's files or credentials: it asks `claude auth status`
// whether the user is logged in (exit code and authMethod only).

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Content } from "../../core";
import { errorMessage } from "../../shared/errors";
import { createLiveGroups, liveBashGroups, type LiveGroups } from "../../shared/live-groups";
import { descendantPids, isPidAlive, killGroupNow, terminateTree } from "../../shared/process-tree";
import { attachStderrTail, type StdioStderrTail } from "../../shared/stdio-mcp";
import { stripTerminalControls } from "../../shared/terminal-text";
import { createClaudeTranslator, type ClaudeTranslator, type TranslatorItem } from "./claude-stream";
import type { EngineDriver, EngineDriverContext, EngineTurn, EngineTurnResult } from "./engine-types";

const AUTH_TIMEOUT_MS = 20_000;
const ABORT_GRACE_MS = 5_000;
const EXIT_WAIT_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const STDERR_CHARS = 2_000;
/** A longer line is not a message of the protocol. */
const MAX_LINE_CHARS = 64 * 1024 * 1024;

const LOST = /No conversation found with session ID/i;
const IN_USE = /Session ID \S+ is already in use/i;
/** `claude auth status` methods that are not the subscription login. */
const API_AUTH: ReadonlySet<string> = new Set(["api_key", "api_key_helper", "third_party"]);

export interface ClaudeCliOptions extends EngineDriverContext {
  command: string;
  model?: string | undefined;
  /** `--max-turns`, only when the user asked for a limit. */
  maxTurns?: number | undefined;
  mcpConfigPath: string;
  /** Full name of the permission prompt tool. */
  permissionTool: string;
  /** Why the subscription login is refused here (a shared front end); absent allows it. */
  requireApiAuth?: string | undefined;
  abortGraceMs?: number;
}

export type ClaudeAuth =
  | { kind: "ok"; method: string }
  | { kind: "none" }
  | { kind: "missing" }
  | { kind: "error"; message: string };

interface Run {
  code: number | string | null;
  stdout: string;
}

function run(command: string, args: string[], env: Record<string, string>, cwd: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { env, cwd, timeout: AUTH_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const code = err ? ((err as NodeJS.ErrnoException).code ?? err.signal ?? "error") : 0;
      resolve({ code, stdout });
    });
    child.stdin?.end();
  });
}

/** Whether the user is logged in, and how. Nothing else of the answer is kept. */
export async function claudeAuthStatus(command: string, env: Record<string, string>, cwd: string): Promise<ClaudeAuth> {
  const r = await run(command, ["auth", "status"], env, cwd);
  if (r.code === "ENOENT") return { kind: "missing" };
  let method: string | undefined;
  try {
    const parsed = JSON.parse(r.stdout) as { authMethod?: unknown };
    if (typeof parsed.authMethod === "string") method = parsed.authMethod;
  } catch {
    // older output: the exit code decides
  }
  if (method === "none" || r.code === 1) return { kind: "none" };
  if (r.code !== 0) return { kind: "error", message: `\`${command} auth status\` failed (${r.code}).` };
  return { kind: "ok", method: method ?? "unknown" };
}

export async function claudeVersion(command: string, env: Record<string, string>, cwd: string): Promise<string | undefined> {
  const r = await run(command, ["--version"], env, cwd);
  return r.code === 0 ? stripTerminalControls(r.stdout.trim().split("\n")[0] ?? "") || undefined : undefined;
}

export function claudeArgs(o: Pick<ClaudeCliOptions, "mcpConfigPath" | "permissionTool" | "model" | "maxTurns">, sessionId: string, resume: boolean): string[] {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--mcp-config", o.mcpConfigPath,
    "--permission-prompt-tool", o.permissionTool,
    ...(o.model ? ["--model", o.model] : []),
    ...(o.maxTurns !== undefined ? ["--max-turns", String(o.maxTurns)] : []),
    resume ? "--resume" : "--session-id", sessionId,
  ];
}

function inputLine(content: readonly Content[], uuid: string): string {
  const blocks = content.map((c) =>
    c.type === "image"
      ? { type: "image", source: { type: "base64", media_type: c.mediaType, data: c.data } }
      : { type: "text", text: c.type === "text" ? c.text : "" },
  );
  return `${JSON.stringify({ type: "user", message: { role: "user", content: blocks }, parent_tool_use_id: null, session_id: "", uuid })}\n`;
}

/** How one attempt of a turn ended: with a result, or because the process did. */
type Ending = { kind: "result"; result: EngineTurnResult } | { kind: "exit"; why: string };

interface Waiting {
  emit: EngineTurn["emit"];
  uuid: string;
  done(ending: Ending): void;
}

interface Proc {
  child: ChildProcess;
  stderr: StdioStderrTail;
  translator: ClaudeTranslator;
  exited: Promise<void>;
  gone: boolean;
  /** A turn of Claude's own (a background task) is running: its result is not ours. */
  ownTurn: boolean;
  /** Lines are handled one after the other. */
  chain: Promise<void>;
  /** What it had started when it was interrupted: they cannot be found once it has exited. */
  below: number[];
}

export function createClaudeCliDriver(o: ClaudeCliOptions): EngineDriver {
  const groups: LiveGroups = createLiveGroups({ parent: liveBashGroups });
  let sessionId = o.externalId;
  /** Claude has this conversation on disk: resume it rather than create it. */
  let onDisk = o.resume;
  let proc: Proc | undefined;
  let waiting: Waiting | undefined;
  let authChecked = false;
  let closed = false;

  const startError = (error: string): EngineTurnResult => ({ stopReason: "error", error, subtype: "startup", isError: true });

  async function checkAuth(): Promise<string | undefined> {
    if (authChecked) return undefined;
    const auth = await claudeAuthStatus(o.command, o.env, o.cwd);
    if (auth.kind === "missing") return `\`${o.command}\` was not found. Install it, or set [engine.claude_cli] command in config.toml.`;
    if (auth.kind === "none") return "Claude is not logged in. Run `claude auth login` in your terminal, then try again.";
    if (auth.kind === "error") return auth.message;
    // `claude -p` uses ANTHROPIC_API_KEY whenever it is set, whatever else it is logged in with.
    if (o.requireApiAuth !== undefined && !o.env.ANTHROPIC_API_KEY && !o.env.ANTHROPIC_AUTH_TOKEN && !API_AUTH.has(auth.method)) {
      return `${o.requireApiAuth} Claude is logged in with "${auth.method}": set ANTHROPIC_API_KEY (use_api_key = true hands it to Claude).`;
    }
    authChecked = true;
    return undefined;
  }

  async function handle(p: Proc, item: TranslatorItem): Promise<void> {
    if (p !== proc) return;
    if (item.type !== "result") {
      if (item.type === "message_start" && !waiting) p.ownTurn = true;
      if (item.type === "engine_info" && item.model !== undefined) onDisk = true;
      await waiting?.emit(item);
      return;
    }
    onDisk ||= item.result.subtype === "success";
    const w = waiting;
    if (!w) {
      p.ownTurn = false;
      return;
    }
    const ids = item.userMessageUuids;
    if (ids && ids.length > 0 ? !ids.includes(w.uuid) : p.ownTurn) {
      p.ownTurn = false;
      return;
    }
    w.done({ kind: "result", result: item.result });
  }

  function spawnProc(): Proc {
    const child = spawn(o.command, claudeArgs(o, sessionId, onDisk), {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so that ending it ends what it started.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    if (child.pid !== undefined) groups.add(child.pid);
    let spawnError: string | undefined;
    const p: Proc = {
      child,
      stderr: attachStderrTail(child.stderr, STDERR_CHARS),
      translator: createClaudeTranslator(),
      exited: Promise.resolve(),
      gone: false,
      ownTurn: false,
      chain: Promise.resolve(),
      below: [],
    };
    const closedStreams = new Promise<void>((resolve) => child.once("close", () => resolve()));
    p.exited = new Promise<void>((resolve) => {
      child.once("error", (err) => {
        spawnError = errorMessage(err);
        resolve();
      });
      child.once("exit", () => resolve());
    });
    void p.exited.then(async () => {
      p.gone = true;
      // What it wrote last is still read; a grandchild holding the pipe open must not stall that.
      await Promise.race([closedStreams, new Promise((r) => setTimeout(r, 500))]);
      await p.chain;
      if (p !== proc) return;
      const tail = stripTerminalControls(o.redact(p.stderr.text())).trim();
      const code = spawnError ?? `exit ${child.exitCode ?? child.signalCode}`;
      proc = undefined;
      waiting?.done({ kind: "exit", why: tail === "" ? `Claude stopped (${code}).` : `Claude stopped (${code}): ${tail}` });
    });
    child.stdin?.on("error", () => {});
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_CHARS && !buffer.includes("\n")) buffer = "";
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        p.chain = p.chain
          .then(async () => {
            for (const item of p.translator.push(message)) await handle(p, item);
          })
          .catch((err) => {
            waiting?.done({ kind: "result", result: { stopReason: "error", error: errorMessage(err), subtype: "driver_error", isError: true } });
          });
      }
    });
    return p;
  }

  /** Ends a process and everything it started; the descendants are listed before it can exit. */
  async function end(p: Proc): Promise<void> {
    const pid = p.child.pid;
    if (pid === undefined) return;
    const below = new Set([...p.below, ...(await descendantPids(pid))]);
    p.child.stdin?.end();
    await Promise.race([p.exited, new Promise((r) => setTimeout(r, EXIT_WAIT_MS))]);
    await terminateTree(pid, KILL_GRACE_MS);
    if (process.platform !== "win32") await killGroupNow(pid);
    await Promise.all([...below].filter(isPidAlive).map((child) => terminateTree(child, KILL_GRACE_MS)));
    groups.remove(pid);
  }

  /** One attempt: the message goes to the running process (started when needed). */
  function attempt(turn: EngineTurn, signal: AbortSignal): Promise<Ending> {
    proc ??= spawnProc();
    const p = proc;
    return new Promise<Ending>((resolve) => {
      const uuid = randomUUID();
      let grace: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        void descendantPids(p.child.pid ?? 0)
          .then((pids) => {
            p.below = pids;
          })
          .finally(() => p.child.kill("SIGINT"));
        grace = setTimeout(() => done({ kind: "result", result: { stopReason: "cancelled", subtype: "cancelled", isError: true } }), o.abortGraceMs ?? ABORT_GRACE_MS);
      };
      const done = (ending: Ending): void => {
        if (waiting?.uuid !== uuid) return;
        waiting = undefined;
        clearTimeout(grace);
        signal.removeEventListener("abort", onAbort);
        resolve(ending);
      };
      waiting = { emit: turn.emit, uuid, done };
      signal.addEventListener("abort", onAbort, { once: true });
      if (p.gone) {
        done({ kind: "exit", why: "Claude stopped." });
        return;
      }
      p.child.stdin?.write(inputLine(turn.content, uuid));
    });
  }

  async function rebind(turn: EngineTurn): Promise<void> {
    sessionId = randomUUID();
    onDisk = false;
    await turn.emit({ type: "engine_session", externalId: sessionId, reason: "Claude no longer has the previous conversation" });
    await turn.emit({
      type: "engine_notice",
      message: "Claude no longer has this conversation: it continues in a new one that does not see the earlier turns.",
    });
  }

  /** Ends the process so that the next attempt starts a new one. */
  async function restart(): Promise<void> {
    const p = proc;
    proc = undefined;
    // Its exit is no longer watched: nothing may stay waiting for it.
    waiting?.done({ kind: "exit", why: "Claude was closed." });
    if (p) await end(p);
  }

  return {
    async prompt(turn, signal) {
      if (closed) return startError("The session is closed.");
      const refused = await checkAuth();
      if (refused !== undefined) return startError(refused);
      for (let tries = 0; ; tries++) {
        if (signal.aborted) return { stopReason: "cancelled", subtype: "cancelled", isError: true };
        const ending = await attempt(turn, signal);
        if (signal.aborted) {
          // The interrupted process is not reused: the next prompt resumes the conversation.
          await restart();
          return ending.kind === "result"
            ? { ...ending.result, stopReason: "cancelled", error: undefined }
            : { stopReason: "cancelled", subtype: "cancelled", isError: true };
        }
        const failure = ending.kind === "exit" ? ending.why : ending.result.isError ? (ending.result.error ?? "") : "";
        if (tries === 0 && onDisk && LOST.test(failure)) {
          await restart();
          await rebind(turn);
          continue;
        }
        if (tries === 0 && !onDisk && IN_USE.test(failure)) {
          await restart();
          onDisk = true;
          continue;
        }
        return ending.kind === "result" ? ending.result : startError(ending.why);
      }
    },
    async close() {
      closed = true;
      await restart();
    },
  };
}
