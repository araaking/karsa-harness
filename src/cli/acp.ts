// `karsa acp`: Karsa as an Agent Client Protocol agent over stdio (JSON-RPC 2.0, one message per line).
//
// stdout carries ONLY protocol messages. Every warning, diagnostic and review notice goes to stderr.
// The protocol itself lives in src/acp; this file gives it real Karsa sessions: memory, skills,
// background review, MCP servers from the client, and the permission gate.

import { rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Type } from "@sinclair/typebox";
import pkg from "../../package.json";
import {
  createAcpServer,
  ErrorCode,
  RpcError,
  sessionNotFound,
  type ClientFs,
  type ClientTerminal,
  type HostSession,
  type McpServerSpec,
  type OpenParams,
  type SessionHost,
} from "../acp";
import { connectMcpServers, type McpServerInput } from "../mcp";
import { resolveHome, type SessionModeName } from "../config";
import { conversationItems, createFileStateStore, hashContent, type FileStateStore, type Tool } from "../core";
import { truncateMiddle } from "../tools";
import { capDiffText, looksBinary } from "../tools/util";
import { deleteCheckpoints } from "./checkpoints";
import { EXIT_REVIEW_NOTICE } from "./chat";
import { errorMessage, type CliDeps, type InStream } from "./deps";
import { imageByteLimitForConfig } from "./llm";
import {
  findSessionFolder,
  findStoredSessionDirAnywhere,
  listStoredSessions,
  readStoredConversation,
  readStoredTitle,
  saveStoredTitle,
} from "./acp-store";
import { loadCliConfig, resolveApiKey, secretEnvNames, shellBaseEnv, type LoadedConfig } from "./session";
import { createSessionHost, type SessionHost as KarsaSessionHost } from "./session-host";
import { loadSessionForResume } from "./session-store";

export const ACP_HELP = `Usage: karsa acp [options]

Runs Karsa as an Agent Client Protocol (ACP) agent: JSON-RPC 2.0 on stdin and stdout, one message
per line. Start it from an ACP client (Zed, troupe) instead of typing into it.

Options:
      --model <id>   Use this model instead of the one in the config
  -h, --help         Show this help

Permission questions are sent to the client. stdout carries only protocol messages; warnings and
review notices go to stderr. The agent exits (code 0) when the client closes stdin.
`;

const ACP_OPTIONS = {
  model: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export interface LineSource {
  lines: AsyncIterable<string>;
  /** Ends the input early (an interrupt); the lines iterator then finishes. */
  stop(): void;
  readonly ended: boolean;
}

/** Splits a UTF-8 stream into lines on `\n` (a trailing `\r` is dropped). A last line without a newline is still delivered at EOF. */
export function createLineSource(stdin: InStream): LineSource {
  let stop!: () => void;
  const stopped = new Promise<"stop">((resolve) => {
    stop = () => resolve("stop");
  });
  let ended = false;
  async function* lines(): AsyncGenerator<string> {
    stdin.setEncoding?.("utf8");
    const iterator = (stdin as AsyncIterable<string | Uint8Array>)[Symbol.asyncIterator]();
    const decoder = new TextDecoder();
    let buffer = "";
    let atEof = false;
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), stopped]);
        if (next === "stop") break;
        if (next.done) {
          atEof = true;
          break;
        }
        const chunk = next.value;
        buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let i = buffer.indexOf("\n");
        while (i >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          yield line.endsWith("\r") ? line.slice(0, -1) : line;
          i = buffer.indexOf("\n");
        }
      }
      if (atEof && buffer.trim() !== "") yield buffer;
    } finally {
      ended = true;
      try {
        void Promise.resolve(iterator.return?.()).catch(() => {});
      } catch {
        // ignore
      }
    }
  }
  return {
    lines: lines(),
    stop,
    get ended() {
      return ended;
    },
  };
}

export async function acpCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: ACP_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(ACP_HELP);
    return 0;
  }
  const stderr = (text: string): void => void deps.stderr.write(text);
  const warn = (m: string): void => stderr(`warning: ${m}\n`);

  // Loaded once. A problem is told on stderr and answered per session, never printed on stdout.
  let loaded: LoadedConfig | undefined;
  let startupError: string | undefined;
  try {
    loaded = await loadCliConfig(deps);
    resolveApiKey(loaded.config, deps.env);
  } catch (e) {
    startupError = errorMessage(e);
    stderr(`error: ${startupError}\n`);
  }
  const home = loaded?.home ?? resolveHome(deps.env, deps.homedir ?? homedir());
  const secretValues = loaded
    ? secretEnvNames(loaded.config)
        .map((name) => deps.env[name])
        .filter((v): v is string => v !== undefined && v !== "")
    : [];
  const redact = (text: string): string => {
    let out = text;
    for (const secret of secretValues) out = out.split(secret).join("***");
    return out;
  };

  const skipExitReview = new AbortController();
  const input = createLineSource(deps.stdin);
  let interrupted = false;
  const offInterrupt = deps.interrupts?.(() => {
    if (!input.ended) {
      interrupted = true;
      input.stop();
    } else {
      skipExitReview.abort();
    }
  });

  const host = createHost({
    deps,
    home,
    loaded,
    startupError,
    model: values.model,
    warn,
    stderr,
    skip: skipExitReview.signal,
  });

  const server = createAcpServer({
    lines: input.lines,
    write: (line) => void deps.stdout.write(`${line}\n`),
    host,
    agentInfo: { name: "karsa", title: "Karsa", version: pkg.version },
    redact,
    onDiagnostic: (m) => stderr(`acp: ${m}\n`),
    ...(loaded ? { maxImageBytes: imageByteLimitForConfig(loaded.config) } : {}),
  });
  try {
    await server.run();
  } finally {
    offInterrupt?.();
  }
  return interrupted ? 130 : 0;
}

interface HostContext {
  deps: CliDeps;
  home: string;
  loaded: LoadedConfig | undefined;
  startupError: string | undefined;
  model: string | undefined;
  warn(message: string): void;
  stderr(text: string): void;
  skip: AbortSignal;
}

function mcpServerInputs(specs: McpServerSpec[], warn: (m: string) => void): McpServerInput[] {
  const out: McpServerInput[] = [];
  for (const spec of specs) {
    switch (spec.kind) {
      case "stdio":
        out.push({ name: spec.name, command: spec.command, args: spec.args, env: spec.env });
        break;
      case "http":
        out.push({ name: spec.name, url: spec.url, headers: spec.headers, transport: "http" });
        break;
      case "sse":
        out.push({ name: spec.name, url: spec.url, headers: spec.headers, transport: "sse" });
        break;
      default:
        warn(`MCP server "${spec.name}" was skipped: unsupported transport (${spec.type}).`);
    }
  }
  return out;
}

const errResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const okResult = (text: string, details?: unknown) => ({
  content: [{ type: "text" as const, text }],
  ...(details !== undefined ? { details } : {}),
});

/** A `read` tool backed by the ACP client's file system instead of the local disk. */
function clientReadTool(fs: ClientFs, cwd: string, fileState?: FileStateStore): Tool {
  const schema = Type.Object({
    path: Type.String({ minLength: 1, description: "File to read (absolute, or relative to the working directory)." }),
    offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number to start from." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
  });
  const absOf = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  return {
    name: "read",
    readOnly: true,
    description: "Read a text file from the client's file system (this client provides files over ACP, not the local disk).",
    parameters: schema,
    describe(params) {
      const raw = String(((params as { path?: unknown } | null)?.path ?? "") as string);
      const resource = raw !== "" ? absOf(raw) : raw;
      return { action: "read", resource, summary: `Read ${resource}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const path = typeof p.path === "string" ? p.path : "";
      if (path === "") return errResult("read needs a path.");
      const abs = absOf(path);
      let content: string;
      try {
        content = await fs.readTextFile(abs, signal);
      } catch (e) {
        return errResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      // The model has now seen the client's text: a local edit of the same content counts as fresh.
      fileState?.recordRead(abs, { mtimeMs: 0, size: Buffer.byteLength(content, "utf8") }, hashContent(content));
      const lines = content.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      const offset = typeof p.offset === "number" && p.offset >= 1 ? Math.floor(p.offset) : 1;
      const limit = typeof p.limit === "number" && p.limit >= 1 ? Math.floor(p.limit) : 2000;
      if (lines.length === 0 && offset <= 1) return okResult("", { path: abs, totalLines: 0 }); // an empty file reads as empty, not as an error
      if (offset > lines.length) return errResult(`offset ${offset} is beyond the end of the file (${lines.length} lines).`);
      const slice = lines.slice(offset - 1, offset - 1 + Math.min(limit, 2000)).join("\n");
      const capped = truncateMiddle(slice);
      const complete = offset === 1 && offset - 1 + Math.min(limit, 2000) >= lines.length && !capped.truncated;
      const text = complete
        ? capped.text
        : `${capped.text}\n[showing lines ${offset}-${offset - 1 + Math.min(limit, 2000, lines.length - offset + 1)} of ${lines.length}; use offset/limit to read more]`;
      return okResult(text, { path: abs, totalLines: lines.length });
    },
  };
}

/** A `write` tool backed by the ACP client's file system. */
function clientWriteTool(fs: ClientFs, cwd: string, fileState?: FileStateStore): Tool {
  const schema = Type.Object({
    path: Type.String({ minLength: 1, description: "File to write (absolute, or relative to the working directory)." }),
    content: Type.String({ description: "The complete file content." }),
  });
  const absOf = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  return {
    name: "write",
    description: "Write a file on the client's file system (this client provides files over ACP, not the local disk).",
    parameters: schema,
    describe(params) {
      const raw = String(((params as { path?: unknown } | null)?.path ?? "") as string);
      const resource = raw !== "" ? absOf(raw) : raw;
      return { action: "write", resource, summary: `Write ${resource}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const path = typeof p.path === "string" ? p.path : "";
      const content = typeof p.content === "string" ? p.content : undefined;
      if (path === "" || content === undefined) return errResult("write needs a path and content.");
      const abs = absOf(path);
      let prevState: "absent" | "known" | "unknown" = "unknown";
      let previousText: string | undefined;
      if (fs.canRead) {
        try {
          const prev = await fs.readTextFile(abs, signal);
          const buf = Buffer.from(prev, "utf8");
          if (buf.length <= 256 * 1024 && !looksBinary(buf)) {
            previousText = prev;
            prevState = "known";
          }
        } catch (e) {
          const msg = errorMessage(e).toLowerCase();
          if (msg.includes("not found") || msg.includes("enoent") || msg.includes("no such")) {
            prevState = "absent";
          }
        }
      }
      try {
        await fs.writeTextFile(abs, content, signal);
      } catch (e) {
        return errResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }
      // Client writes are never blocked by the store; they only record what the file now holds.
      fileState?.recordWrite(abs, { mtimeMs: 0, size: Buffer.byteLength(content, "utf8") }, hashContent(content));
      const newCapped = capDiffText(content);
      const oldCapped = previousText !== undefined ? capDiffText(previousText) : undefined;
      const diff =
        prevState === "absent" || oldCapped !== undefined
          ? {
              path: abs,
              ...(oldCapped ? { oldText: oldCapped.text } : {}),
              newText: newCapped.text,
              truncated: newCapped.truncated || (oldCapped?.truncated ?? false),
            }
          : undefined;
      return okResult(`Wrote ${abs} (${Buffer.byteLength(content, "utf8")} bytes).`, {
        path: abs,
        ...(diff ? { diff } : {}),
      });
    },
  };
}

/** A `bash` tool backed by the ACP client's terminal. */
function clientBashTool(
  term: ClientTerminal,
  cwd: string,
  bashCfg: { timeoutS: number; maxTimeoutS: number },
): Tool {
  const schema = Type.Object({
    command: Type.String({ minLength: 1, description: "Shell command to run in the client's terminal." }),
    timeout_s: Type.Optional(Type.Integer({ minimum: 1, description: "Timeout in seconds (capped by the configured maximum)." })),
  });
  return {
    name: "bash",
    description: "Run a shell command in the client's terminal (this client provides execution over ACP, not the local shell).",
    parameters: schema,
    describe(params) {
      const command = String(((params as { command?: unknown } | null)?.command ?? "") as string);
      return { action: "bash", resource: command, summary: `Run: ${command}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const command = typeof p.command === "string" ? p.command : "";
      if (command === "") return errResult("bash needs a command.");
      const requested = typeof p.timeout_s === "number" && p.timeout_s >= 1 ? Math.floor(p.timeout_s) : bashCfg.timeoutS;
      const timeoutMs = Math.min(requested, bashCfg.maxTimeoutS) * 1000;
      const started = Date.now();
      let id: string;
      try {
        id = await term.create(command, [], cwd, signal);
      } catch (e) {
        return errResult(`The client terminal could not start the command: ${errorMessage(e)}`);
      }
      try {
        const waitP = term.waitForExit(id, signal).then(
          (v) => ({ kind: "exit" as const, v }),
          () => ({ kind: "exit" as const, v: null }),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutP = new Promise<{ kind: "timeout" }>((res) => {
          timer = setTimeout(() => res({ kind: "timeout" }), timeoutMs);
        });
        const abortP = new Promise<{ kind: "abort" }>((res) => {
          if (signal === undefined) return;
          if (signal.aborted) res({ kind: "abort" });
          else signal.addEventListener("abort", () => res({ kind: "abort" }), { once: true });
        });
        const raced = await Promise.race([waitP, timeoutP, abortP]);
        if (timer !== undefined) clearTimeout(timer);
        let exitStatus = raced.kind === "exit" ? raced.v : null;
        if (raced.kind !== "exit") {
          // Kill, then give the EXIT a short grace to actually land before collecting output —
          // fetching output/release immediately can lose the final output and leave the client's
          // process running. Cleanup calls deliberately carry NO abort signal: an aborted signal
          // would cancel the very requests that end the terminal.
          await term.kill(id).catch(() => {});
          const grace = await Promise.race([
            term.waitForExit(id).then((v) => v, () => null),
            new Promise<null>((res) => setTimeout(() => res(null), 2000)),
          ]);
          exitStatus = grace;
        }
        const out = await term.output(id).catch(() => ({ output: "", exitStatus: null }));
        if (exitStatus === null) exitStatus = out.exitStatus ?? null;
        const exitCode = exitStatus?.exitCode ?? null;
        const durationS = (Date.now() - started) / 1000;
        const body = truncateMiddle(out.output);
        const suffix =
          raced.kind === "abort"
            ? "[interrupted]"
            : raced.kind === "timeout"
              ? `[killed after ${Math.round(durationS)}s timeout]`
              : exitStatus?.signal
                ? `[terminated by ${exitStatus.signal}, ${durationS.toFixed(1)}s]`
                : `[exit ${exitCode ?? "?"}, ${durationS.toFixed(1)}s]`;
        const text = body.text !== "" ? `${body.text}\n${suffix}` : suffix;
        const isError = raced.kind !== "exit" || exitCode !== 0;
        return {
          content: [{ type: "text" as const, text }],
          details: { exitCode, durationS, truncated: body.truncated, timedOut: raced.kind === "timeout", terminalId: id },
          ...(isError ? { isError: true } : {}),
        };
      } finally {
        await term.release(id).catch(() => {});
      }
    },
  };
}

/** The session folder must exist: a wrong `cwd` is the client's mistake, told as invalid params. */
async function requireFolder(cwd: string): Promise<void> {
  let ok = false;
  try {
    ok = (await stat(cwd)).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) throw new RpcError(ErrorCode.InvalidParams, `cwd is not an existing folder: ${cwd}`);
}

function createHost(ctx: HostContext): SessionHost {
  const { deps, home, warn } = ctx;

  async function openHostSession(params: OpenParams, sessionId: string | undefined) {
    if (ctx.startupError !== undefined || ctx.loaded === undefined) {
      throw new RpcError(ErrorCode.InternalError, ctx.startupError ?? "Karsa could not load its configuration.");
    }
    const loaded = ctx.loaded;
    const stored =
      sessionId !== undefined
        ? await (async () => {
            if ((await findSessionFolder(home, params.cwd, sessionId)) === undefined) throw sessionNotFound(sessionId);
            return loadSessionForResume(home, params.cwd, sessionId);
          })()
        : undefined;

    await requireFolder(params.cwd);
    const mcp = await connectMcpServers(mcpServerInputs(params.mcpServers, warn), {
      cwd: params.cwd,
      env: shellBaseEnv(deps.env, secretEnvNames(loaded.config)),
      onWarning: warn,
      clientVersion: pkg.version,
    });
    // When the client advertised its fs/terminal, those tools run over ACP instead of locally.
    const toolOverrides: Tool[] = [];
    const fileState = createFileStateStore();
    if (params.clientFs?.canRead) toolOverrides.push(clientReadTool(params.clientFs, params.cwd, fileState));
    if (params.clientFs?.canWrite) toolOverrides.push(clientWriteTool(params.clientFs, params.cwd, fileState));
    if (params.clientTerminal) {
      toolOverrides.push(clientBashTool(params.clientTerminal, params.cwd, loaded.config.bash));
    }
    let host: KarsaSessionHost;
    try {
      host = await createSessionHost({
        deps,
        loaded,
        session: {
          mode: "interactive",
          allow: [],
          allowAll: false,
          ...(ctx.model !== undefined ? { model: ctx.model } : {}),
          cwd: params.cwd,
          extraTools: mcp.tools,
          gateObserver: params.onGateDecision,
          ...(toolOverrides.length > 0 ? { toolOverrides } : {}),
          fileState,
          ...(params.clientFs?.canWrite ? { clientDelegatedFs: true } : {}),
          ...(params.additionalDirectories !== undefined
            ? { additionalCwds: params.additionalDirectories }
            : {}),
          ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
          ...(params.onPlan !== undefined ? { onPlan: params.onPlan } : {}),
          ...(stored ? { resume: stored } : {}),
        },
        // The ACP server subscribes to the agent itself, so no `emit`. Review notices never go
        // to the protocol stream.
        transport: {
          ask: params.ask,
          ...(params.askUser ? { askUser: params.askUser } : {}),
          notice: (line) => ctx.stderr(`${line}\n`),
          warn,
        },
        features: { checkpoints: false, review: true, steering: true },
      });
    } catch (e) {
      await mcp.stop();
      throw e;
    }
    const { session } = host;
    let currentTitle = stored ? await readStoredTitle(stored.dir) : undefined;

    let closed: Promise<void> | undefined;
    const hostSession: HostSession = {
      id: session.sessionId,
      agent: session.agent,
      tools: session.tools,
      contextWindow: session.contextWindow,
      showThinking: loaded.config.ui?.showThinking === true,
      get mode() {
        return session.mode;
      },
      get model() {
        return session.agent.model;
      },
      get title() {
        return currentTitle;
      },
      availableModels: [
        { modelId: loaded.config.llm.model },
        ...Object.keys(loaded.config.pricing)
          .filter((m) => m !== loaded.config.llm.model)
          .map((modelId) => ({ modelId })),
      ],
      availableCommands: host.commands.list().map((c) => ({
        name: c.name,
        description: c.description || `/${c.name}`,
        ...(c.argumentHint !== undefined ? { input: { hint: c.argumentHint } } : {}),
      })),
      setTitle: async (title) => {
        currentTitle = title;
        await saveStoredTitle(session.dir, title).catch((e) => warn(`could not save session title: ${errorMessage(e)}`));
      },
      expandCommand: (name, args) => host.runCommand(name, args),
      setMode: (mode) => session.setMode(mode as SessionModeName),
      setModel: (modelId) => {
        session.agent.setModel(modelId, session.windowOf(modelId));
      },
      setShowThinking: () => {
        // The ACP server owns the translator flag; nothing session-side to flip.
      },
      deleteStored: async () => {
        // This session's OWN folder — never an id lookup that could match another project's log.
        await rm(session.dir, { recursive: true, force: true });
        deleteCheckpoints(home, session.sessionId);
      },
      close() {
        closed ??= (async () => {
          const mcpStopped = mcp.stop();
          try {
            await host.close({ skip: ctx.skip, onWait: () => ctx.stderr(`${EXIT_REVIEW_NOTICE}\n`) });
          } finally {
            await mcpStopped;
          }
        })();
        return closed;
      },
    };
    return { session: hostSession, stored };
  }

  return {
    async create(params) {
      return (await openHostSession(params, undefined)).session;
    },
    async open(sessionId, params) {
      const { session, stored } = await openHostSession(params, sessionId);
      return { session, conversation: stored ? conversationItems(stored.entries) : [] };
    },
    async readConversation(sessionId, cwd) {
      const conversation = await readStoredConversation(home, cwd, sessionId);
      if (conversation === undefined) throw sessionNotFound(sessionId);
      return conversation;
    },
    list: (params) => listStoredSessions(home, params),
    async delete(sessionId) {
      const dir = await findStoredSessionDirAnywhere(home, sessionId);
      if (dir === undefined) throw sessionNotFound(sessionId);
      await rm(dir, { recursive: true, force: true });
      deleteCheckpoints(home, sessionId);
    },
  };
}
