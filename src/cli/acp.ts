// `karsa acp`: Karsa as an Agent Client Protocol agent over stdio (JSON-RPC 2.0, one message per line).
//
// stdout carries ONLY protocol messages. Every warning, diagnostic and review notice goes to stderr.
// The protocol itself lives in src/acp; this file gives it real Karsa sessions: memory, skills,
// background review, MCP servers from the client, and the permission gate.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import pkg from "../../package.json";
import {
  createAcpServer,
  ErrorCode,
  RpcError,
  sessionNotFound,
  type HostSession,
  type McpServerSpec,
  type OpenParams,
  type SessionHost,
} from "../acp";
import { connectMcpServers, type McpStdioServer } from "../mcp";
import { resolveHome } from "../config";
import { conversationItems } from "../core";
import { startReviewer } from "./review";
import { EXIT_REVIEW_NOTICE } from "./chat";
import { errorMessage, type CliDeps, type InStream } from "./deps";
import { findSessionFolder, listStoredSessions, readStoredConversation } from "./acp-store";
import { loadCliConfig, openSession, resolveApiKey, shellBaseEnv, type LoadedConfig } from "./session";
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
  const apiKeyName = loaded?.config.llm.apiKeyEnv ?? "";
  const apiKey = apiKeyName !== "" ? deps.env[apiKeyName] : undefined;
  const redact = (text: string): string => (apiKey ? text.split(apiKey).join("***") : text);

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

function stdioServers(specs: McpServerSpec[], warn: (m: string) => void): McpStdioServer[] {
  const out: McpStdioServer[] = [];
  for (const spec of specs) {
    if (spec.kind === "stdio") out.push({ name: spec.name, command: spec.command, args: spec.args, env: spec.env });
    else warn(`MCP server "${spec.name}" was skipped: only stdio servers are supported (it is ${spec.type}).`);
  }
  return out;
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
    const mcp = await connectMcpServers(stdioServers(params.mcpServers, warn), {
      cwd: params.cwd,
      env: shellBaseEnv(deps.env, loaded.config.llm.apiKeyEnv),
      onWarning: warn,
      clientVersion: pkg.version,
    });
    let session: Awaited<ReturnType<typeof openSession>>;
    try {
      session = await openSession({
        mode: "interactive",
        deps,
        loaded,
        allow: [],
        allowAll: false,
        ...(ctx.model !== undefined ? { model: ctx.model } : {}),
        ask: params.ask,
        onWarning: warn,
        cwd: params.cwd,
        extraTools: mcp.tools,
        gateObserver: params.onGateDecision,
        ...(stored ? { resume: stored } : {}),
      });
    } catch (e) {
      await mcp.stop();
      throw e;
    }

    const reviewer = await startReviewer({
      agent: session.agent,
      kit: session.reviewKit,
      config: loaded.config.review,
      // Review notices never go to the protocol stream.
      notice: (line) => ctx.stderr(`${line}\n`),
    }).catch((e) => {
      warn(`the background review could not start: ${errorMessage(e)}`);
      return undefined;
    });

    let closed: Promise<void> | undefined;
    const hostSession: HostSession = {
      id: session.sessionId,
      agent: session.agent,
      tools: session.tools,
      contextWindow: session.contextWindow,
      close() {
        closed ??= (async () => {
          const mcpStopped = mcp.stop();
          try {
            const review = loaded.config.review;
            if (reviewer && review.onExit && review.exitTimeoutS > 0) {
              await reviewer.finish({
                timeoutMs: review.exitTimeoutS * 1000,
                skip: ctx.skip,
                onWait: () => ctx.stderr(`${EXIT_REVIEW_NOTICE}\n`),
              });
            }
          } catch (e) {
            warn(`the session review failed: ${errorMessage(e)}`);
          } finally {
            reviewer?.dispose();
            await session.stop();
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
  };
}
