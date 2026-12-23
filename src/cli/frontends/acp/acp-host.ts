// Real Karsa sessions for the ACP server: memory, skills, background review, MCP servers from the
// client, and the permission gate.

import { rm, stat } from "node:fs/promises";
import pkg from "../../../../package.json";
import { ErrorCode, RpcError, sessionNotFound, type HostSession, type McpServerSpec, type OpenParams, type SessionHost } from "../../../acp";
import { modeNames, type EngineKind } from "../../../config";
import { conversationItems, filterSecretEnv, type FileStateStore, type Tool } from "../../../core";
import { connectMcpServers, sanitizePart, type McpServerInput } from "../../../mcp";
import { clientBashTool, clientReadTool, clientWriteTool } from "./acp-client-tools";
import { estopReasonFor } from "../../store/estop-store";
import { findSessionFolder, findStoredSessionDirAnywhere, listStoredSessions, readStoredConversation, readStoredTitle, saveStoredTitle } from "../../store/session-list";
import { deleteCheckpoints } from "../../store/checkpoints";
import { configuredModels } from "../../session/model-switch";
import { errorMessage, type CliDeps } from "../../deps";
import { imageByteLimitForConfig } from "../../session/llm";
import { loadConfiguredMcpServers, mcpExposeOptions, mcpStartDir } from "../../session/mcp-config";
import { EXIT_REVIEW_NOTICE } from "../../ui/notices";
import { secretEnvNames, shellBaseEnv, type LoadedConfig } from "../../session/session";
import { createSessionHost, type SessionHost as KarsaSessionHost } from "../../session/session-host";
import { loadSessionForResume } from "../../store/session-store";
import { resolveFolderTrust } from "../../session/session-toolset";
import { claudeDisplayTools } from "../../session/engine-display";

export interface HostContext {
  deps: CliDeps;
  home: string;
  loaded: LoadedConfig | undefined;
  startupError: string | undefined;
  model: string | undefined;
  /** `--engine`, for new sessions (a stored one keeps its own). */
  engine?: EngineKind | undefined;
  warn(message: string): void;
  stderr(text: string): void;
  skip: AbortSignal;
}

/** Claude's own commands that work through `claude -p`; they reach it as typed. */
const CLAUDE_COMMANDS = [
  { name: "compact", description: "Compact the conversation (Claude)", input: { hint: "[what to keep]" } },
  { name: "context", description: "Show the context window use (Claude)" },
  { name: "model", description: "Show or switch Claude's model", input: { hint: "[model]" } },
];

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

export function createHost(ctx: HostContext): SessionHost {
  const { deps, home, warn } = ctx;

  /** The client's servers, without those Karsa already connects from its own config. */
  async function clientMcpInputs(loaded: LoadedConfig, params: OpenParams, warn: (m: string) => void): Promise<McpServerInput[]> {
    const inputs = mcpServerInputs(params.mcpServers, warn);
    if (inputs.length === 0) return inputs;
    // Warnings are left to the session, which loads the same files again.
    const silent = (): void => {};
    const trust = resolveFolderTrust({ cwd: params.cwd, home, deps, onWarning: silent });
    const configured = await loadConfiguredMcpServers({ config: loaded.config, cwd: params.cwd, trust, onWarning: silent });
    const taken = new Set(configured.map((s) => sanitizePart(s.name)));
    return inputs.filter((s) => {
      if (!taken.has(sanitizePart(s.name))) return true;
      warn(`MCP server "${s.name}" from the client was skipped: a server with that name is already configured in Karsa.`);
      return false;
    });
  }

  async function openHostSession(params: OpenParams, sessionId: string | undefined) {
    if (ctx.startupError !== undefined || ctx.loaded === undefined) {
      throw new RpcError(ErrorCode.InternalError, ctx.startupError ?? "Karsa could not load its configuration.");
    }
    const loaded = ctx.loaded;
    // A warning of this session goes to stderr, and to a client that shows notices.
    const sessionWarn = (message: string): void => {
      warn(message);
      params.onWarning?.(message);
    };
    const stored =
      sessionId !== undefined
        ? await (async () => {
            if ((await findSessionFolder(home, params.cwd, sessionId)) === undefined) throw sessionNotFound(sessionId);
            return loadSessionForResume(home, params.cwd, sessionId);
          })()
        : undefined;

    await requireFolder(params.cwd);
    const clientServers = await clientMcpInputs(loaded, params, sessionWarn);
    // When the client advertised its fs/terminal, those tools run over ACP instead of locally. Each
    // agent of the session gets its own set, recording into its own view of what it has read.
    const toolOverrides = (fileState: FileStateStore): Tool[] => [
      ...(params.clientFs?.canRead ? [clientReadTool(params.clientFs, params.cwd, fileState)] : []),
      ...(params.clientFs?.canWrite ? [clientWriteTool(params.clientFs, params.cwd, fileState)] : []),
      ...(params.clientTerminal
        ? [clientBashTool(params.clientTerminal, params.cwd, loaded.config.bash, () => estopReasonFor(home, "bash", "bash"))]
        : []),
    ];
    const host: KarsaSessionHost = await createSessionHost({
      deps,
      loaded,
      session: {
        surface: "acp",
        mode: "interactive",
        allow: [],
        allowAll: false,
        ...(ctx.model !== undefined ? { model: ctx.model } : {}),
        cwd: params.cwd,
        connectExtraMcp: async ({ outputsDir, takenNames }) =>
          connectMcpServers(clientServers, {
            cwd: await mcpStartDir({
              cwd: params.cwd,
              home,
              trusted: resolveFolderTrust({ cwd: params.cwd, home, deps, onWarning: () => {} }).trusted,
            }),
            env: filterSecretEnv(shellBaseEnv(deps.env, secretEnvNames(loaded.config))),
            onWarning: sessionWarn,
            clientVersion: pkg.version,
            ...mcpExposeOptions(loaded.config, outputsDir),
            maxImageBytes: imageByteLimitForConfig(loaded.config),
            takenNames,
          }),
        gateObserver: params.onGateDecision,
        toolOverrides,
        ...(params.clientFs?.canWrite ? { clientDelegatedFs: true } : {}),
        ...(params.additionalDirectories !== undefined
          ? { additionalCwds: params.additionalDirectories }
          : {}),
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        ...(params.onPlan !== undefined ? { onPlan: params.onPlan } : {}),
        ...(stored ? { resume: stored } : ctx.engine !== undefined ? { engine: ctx.engine } : {}),
      },
      // The ACP server subscribes to the agent itself, so no `emit`. Review notices never go
      // to the protocol stream.
      transport: {
        ask: params.ask,
        ...(params.askUser ? { askUser: params.askUser } : {}),
        notice: (line) => ctx.stderr(`${line}\n`),
        warn: sessionWarn,
      },
      features: { checkpoints: false, review: true, steering: true },
    });
    const { session } = host;
    let currentTitle = stored ? await readStoredTitle(stored.dir) : undefined;

    let closed: Promise<void> | undefined;
    const commands = host.commands.list().map((c) => ({
      name: c.name,
      description: c.description || `/${c.name}`,
      ...(c.argumentHint !== undefined ? { input: { hint: c.argumentHint } } : {}),
    }));
    const external = session.native === undefined;
    const hostSession: HostSession = {
      id: session.sessionId,
      agent: session.agent,
      tools: external ? [...claudeDisplayTools(), ...session.tools] : session.tools,
      contextWindow: session.contextWindow,
      showThinking: loaded.config.ui?.showThinking === true,
      get model() {
        return session.agent.model;
      },
      get title() {
        return currentTitle;
      },
      availableCommands: external ? [...commands, ...CLAUDE_COMMANDS.filter((c) => !commands.some((own) => own.name === c.name))] : commands,
      setTitle: async (title) => {
        currentTitle = title;
        await saveStoredTitle(session.dir, title).catch((e) => sessionWarn(`could not save session title: ${errorMessage(e)}`));
      },
      dispatchLine: (text) => host.dispatchLine(text),
      setShowThinking: () => {
        // The ACP server owns the translator flag; nothing session-side to flip.
      },
      deleteStored: async () => {
        // This session's OWN folder — never an id lookup that could match another project's log.
        await rm(session.dir, { recursive: true, force: true });
        deleteCheckpoints(home, session.sessionId);
      },
      close() {
        closed ??= host.close({ skip: ctx.skip, onWait: () => ctx.stderr(`${EXIT_REVIEW_NOTICE}\n`) });
        return closed;
      },
    };
    // Modes and the model list are Karsa's: an external engine's settings decide, so none are offered.
    if (!external) {
      Object.defineProperty(hostSession, "mode", { get: () => session.mode, enumerable: true });
      hostSession.modeIds = modeNames(loaded.config.modes);
      hostSession.availableModels = configuredModels(loaded.config).map((modelId) => ({ modelId }));
      hostSession.setMode = (mode) => session.setMode(mode);
      hostSession.setModel = (modelId) => session.setModel(modelId);
    }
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
