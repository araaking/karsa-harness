// A session whose work an external engine does (`openSession` loads this only then). Karsa keeps the
// front ends, the session log, checkpoints, the emergency stop, memory and the MCP servers; the engine
// keeps its own model, tools, settings and history.

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import pkg from "../../../package.json";
import { DEFAULT_ENGINE, mcpNeutralDir, sessionDir, sessionLogPath, sessionOutputsDir, type Config } from "../../config";
import { createFileSink, SessionLog, type Tool } from "../../core";
import { startMemory, type MemorySession } from "../../memory";
import type { McpTools } from "../../mcp";
import { writePrivateFile } from "../../shared/atomic-file";
import { CliError, errorMessage } from "../deps";
import { PERMISSION_TOOL_FULL, startBridge, type Bridge } from "../engine/bridge-server";
import { createClaudeCliDriver } from "../engine/claude-cli";
import { engineChildEnv } from "../engine/engine-env";
import { ExternalAgent } from "../engine/external-agent";
import { claimEngineNotice } from "../store/engine-notice-store";
import { estopReasonFor, readEstopState } from "../store/estop-store";
import { makeMemoryProvider } from "./config-loader";
import { describeClaudeTool } from "./engine-display";
import { claudePermissionPrompt, createEnginePermission } from "./engine-permission";
import { assertSharedUseAllowed, ENGINE_LABELS, ENGINE_NOTICE_VERSION, engineNotice, type ExternalEngineKind } from "./engine-select";
import { imageByteLimitForConfig } from "./llm";
import { connectConfiguredMcpServers } from "./mcp-config";
import { checkpointCalls, createSessionCheckpoints } from "./session-checkpoints";
import { createSessionRedactor, secretEnvNames, shellBaseEnv } from "./session-env";
import { applySessionRetention, createSpillCap } from "./session-housekeeping";
import { describeToolCall, resolveFolderTrust } from "./session-toolset";
import type { Session, SessionOptions } from "./session-types";

/** A permission question may wait for the user; Claude must not give up on Karsa's server meanwhile. */
const MCP_TIMEOUT_MS = 86_400_000;

/** What of Karsa's settings does not reach the engine, said once per session. */
function warnIgnored(opts: SessionOptions, config: Config, label: string): void {
  const flags = [
    opts.allow.length > 0 && "--allow",
    opts.allowAll && "--allow-all",
    opts.permissionMode !== undefined && "--permission",
    opts.sessionMode !== undefined && "--mode",
    opts.systemPrompt !== undefined && "the client's system prompt",
  ].filter((f) => f !== false);
  if (flags.length > 0) opts.onWarning(`${label}: ${flags.join(", ")} ignored; Claude's own settings decide what may run.`);
  const { maxCostUsd, maxCostUsdPerDay, maxCostUsdPerMonth } = config.limits;
  if ([maxCostUsd, maxCostUsdPerDay, maxCostUsdPerMonth].some((v) => v !== undefined)) {
    opts.onWarning(`${label}: the spend limits in [limits] are not enforced; costs shown are Claude's own estimates and are not in \`karsa stats\`.`);
  }
  if (config.verify !== undefined || (config.hooks?.length ?? 0) > 0 || (config.sandbox?.mode ?? "off") !== "off") {
    opts.onWarning(`${label}: [verify], [[hooks]] and [sandbox] do not apply to Claude's tools.`);
  }
}

export async function openExternalSession(opts: SessionOptions, kind: ExternalEngineKind): Promise<Session> {
  const { deps, loaded, onWarning } = opts;
  const { config, home } = loaded;
  const label = ENGINE_LABELS[kind];
  if (kind === "acp") throw new CliError(`${label} is not available yet in this version. Use --engine claude-cli or --engine karsa.`);
  const cwd = opts.cwd ?? deps.cwd;
  assertSharedUseAllowed(config, kind, opts.shared);
  // `claude -p` runs a project's hooks and connects its MCP servers without asking.
  const trust = resolveFolderTrust({ cwd, home, deps, onWarning: () => {} });
  if (!trust.trusted) {
    throw new CliError(
      `${label} only runs in a folder you trust: the CLI would run the project's .claude settings hooks and connect its ` +
        `.mcp.json servers without asking. Run \`karsa trust ${trust.quotedRoot}\` first.`,
    );
  }
  const settings = (config.engine ?? DEFAULT_ENGINE).claudeCli;
  const resume = opts.resume;
  const sessionId = resume ? resume.replay.header.id : (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = resume ? resume.dir : sessionDir(home, cwd, sessionId, deps.now());
  const outputsDir = sessionOutputsDir(dir);
  const hiddenEnv = secretEnvNames(config);
  const redactor = createSessionRedactor(config, deps.env, hiddenEnv);
  const redact = (text: string): string => redactor?.redact(text) ?? text;

  warnIgnored(opts, config, label);
  let firstTime = true;
  try {
    firstTime = claimEngineNotice(home, kind, ENGINE_NOTICE_VERSION, deps.now());
  } catch (e) {
    onWarning(`could not record the engine notice: ${errorMessage(e)}`);
  }
  if (firstTime) onWarning(engineNotice(kind));

  const rebind = resume?.entries.findLast((e) => e.type === "engine/rebind")?.data as { externalId?: unknown } | undefined;
  const externalId = typeof rebind?.externalId === "string" ? rebind.externalId : (resume?.replay.header.engine?.externalId ?? randomUUID());

  const sink = createFileSink(sessionLogPath(dir), { durability: config.sessions?.durability });
  const started: { memory?: MemorySession; mcp?: McpTools; extra?: McpTools; bridge?: Bridge } = {};
  const mcpConfigPath = join(dir, "engine-mcp.json");
  const release = async (): Promise<void> => {
    await started.bridge?.close();
    await rm(mcpConfigPath, { force: true }).catch(() => {});
    await Promise.all([started.mcp?.stop().catch(() => {}), started.extra?.stop().catch(() => {})]);
  };
  try {
    if (resume) {
      try {
        await sink.ensureWritable();
      } catch (e) {
        throw new CliError(errorMessage(e));
      }
    }
    applySessionRetention({ config, home, dir, now: deps.now, onWarning });
    const provider = makeMemoryProvider(deps, config);
    const memory = await startMemory(
      provider,
      { cwd, sessionId, onWarning, env: deps.env, folders: { trusted: trust.trusted, neutralDir: mcpNeutralDir(home) } },
      onWarning,
    );
    started.memory = memory;
    const takenNames = [...(opts.extraTools ?? []).map((t) => t.name), ...memory.tools.map((t) => t.name)];
    started.mcp = await connectConfiguredMcpServers({
      // The engine searches its tools itself: every tool is offered, none behind Karsa's tool_search.
      config: { ...config, ...(config.mcp ? { mcp: { ...config.mcp, deferred: "off" as const } } : {}) },
      cwd, home, trust, env: deps.env, hiddenEnv, onWarning, outputsDir, maxImageBytes: imageByteLimitForConfig(config), takenNames,
    });
    started.extra = await opts.connectExtraMcp?.({ outputsDir, takenNames: [...takenNames, ...started.mcp.tools.map((t) => t.name)] });
    const tools: Tool[] = [...memory.tools, ...started.mcp.tools, ...(started.extra?.tools ?? []), ...(opts.extraTools ?? [])];

    const agentRef: { agent?: ExternalAgent } = {};
    const checkpointsOff = deps.env.KARSA_NO_CHECKPOINTS === "1";
    const surface = opts.surface ?? (opts.mode === "unattended" ? "run" : "chat");
    const checkpoints = createSessionCheckpoints({
      config, env: deps.env, home, sessionId, cwd, surface, forced: opts.checkpoints === true,
      agent: () => agentRef.agent, onWarning,
    });

    // Filled in once the server says which names its tools got.
    const karsaTools = new Map<string, Tool>();
    const allowed = new Set<string>();
    const agentOf = () => agentRef.agent;
    const permission = createEnginePermission({
      home, cwd, platform: deps.platform, mode: opts.mode, ask: opts.ask, agent: agentOf, karsaTools, allowed, redact,
      observer: opts.gateObserver, onWarning,
    });
    const serverTools = new Set(memory.tools.map((t) => t.name));
    const bridge = await startBridge({
      tools,
      version: pkg.version,
      permission: claudePermissionPrompt(agentOf, permission),
      turnSignal: () => agentRef.agent?.turnSignal,
      blocked: (tool, args) => {
        let action: string | undefined;
        try {
          action = tool.describe?.(args).action;
        } catch {
          action = undefined;
        }
        return estopReasonFor(home, tool.name, action, { serverTools, args });
      },
      redact,
    });
    started.bridge = bridge;
    for (const [name, tool] of bridge.tools) {
      karsaTools.set(name, tool);
      // As in Karsa's own engine: a memory tool that can be undone needs no question.
      if (memory.tools.includes(tool) && !tool.irreversible) allowed.add(name);
    }
    await writePrivateFile(
      mcpConfigPath,
      `${JSON.stringify({ mcpServers: { karsa: { type: "http", url: bridge.url, headers: bridge.headers, timeout: MCP_TIMEOUT_MS } } })}\n`,
    );

    const model = opts.model ?? settings.model;
    const env = engineChildEnv({
      base: shellBaseEnv(deps.env, hiddenEnv),
      raw: deps.env,
      passthrough: settings.envPassthrough,
      useApiKey: settings.useApiKey,
    });
    const driver = createClaudeCliDriver({
      command: settings.command,
      cwd,
      env,
      externalId,
      // Only a conversation Claude answered in is known to exist there.
      resume: resume !== undefined && resume.entries.some((e) => e.type === "assistant/message"),
      redact,
      model,
      maxTurns: opts.maxTurns,
      mcpConfigPath,
      permissionTool: PERMISSION_TOOL_FULL,
      requireApiAuth: opts.shared !== undefined ? `This session is shared (${opts.shared}).` : undefined,
    });
    const log = new SessionLog({
      sink,
      header: {
        id: sessionId,
        cwd,
        model: model ?? "claude",
        engine: { kind, agent: basename(settings.command), externalId },
      },
      now: deps.now,
      onError: (e) => onWarning(`internal error: ${errorMessage(e)}`),
      ...(resume ? { resume: { lastSeq: resume.replay.lastSeq, headerWritten: true } } : {}),
    });
    const costUsd = (resume?.entries ?? []).reduce((sum, e) => {
      const cost = e.type === "engine/result" ? (e.data as { costEstimateUsd?: unknown }).costEstimateUsd : undefined;
      return typeof cost === "number" ? sum + cost : sum;
    }, 0);
    const agent = new ExternalAgent({
      driver,
      log,
      model: model ?? "claude",
      maxTurns: opts.maxTurns ?? config.limits.maxTurns,
      sessionId,
      externalId,
      now: deps.now,
      onWarning,
      redactor,
      ...(checkpoints
        ? {
            beforeSend: async (signal: AbortSignal) => {
              await checkpoints.onPromptStart();
              await checkpoints.ready(signal);
            },
          }
        : {}),
      onTurnEnd: (snapshot) => memory.onTurnEnd(snapshot),
      halted: () => (readEstopState(home).all ? estopReasonFor(home, "engine") : undefined),
      maxWallS: opts.maxWallS,
      ...(resume
        ? { resume: { messages: resume.replay.messages, usage: resume.replay.usage, costUsd, lastCall: resume.replay.lastCall } }
        : {}),
    });
    agentRef.agent = agent;
    const capSpill = createSpillCap(config, outputsDir);
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") capSpill();
      if (event.type === "agent_end") void checkpoints?.onTurnEnd();
    });

    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      await agent.close();
      await release();
      try {
        await memory.stop();
      } catch (e) {
        onWarning(`memory stop failed: ${errorMessage(e)}`);
      }
      await checkpoints?.settle();
      capSpill();
    };
    const unavailable = (what: string) => () => {
      throw new CliError(`Not available with ${label}: ${what}.`);
    };

    return {
      agent,
      engine: {
        kind,
        label,
        get externalId() {
          return agent.conversationId;
        },
      },
      sessionId,
      dir,
      trust,
      get model() {
        return agent.model;
      },
      mode: "standard",
      setMode: unavailable("session modes"),
      planMode: false,
      setPlanMode: unavailable("plan mode"),
      permissionMode: "ask",
      // Claude's own settings decide.
      setPermissionMode: () => {},
      config,
      get contextWindow() {
        return agent.contextWindow;
      },
      windowOf: () => undefined,
      knowsModel: () => true,
      setModel: unavailable("switching the model here; type /model <name> to Claude"),
      memory,
      tools,
      skills: undefined,
      resumedMessages: resume ? resume.replay.messages.length : 0,
      costOf: () => undefined,
      overSpendCap: async () => undefined,
      recordSpend: async () => {},
      // Claude names Karsa's tools `mcp__karsa__<name>`: their own summary; the others are Claude's.
      describe: (name, args) => {
        const own = bridge.tools.get(name);
        return (own && describeToolCall([own], own.name, args)) || describeClaudeTool(name, args).summary;
      },
      flushSpend: async () => {},
      stop,
      historyRewritten: () => {},
      ...(started.mcp.prompts ? { mcpPrompts: started.mcp.prompts } : {}),
      checkpointing: checkpoints !== undefined,
      ...checkpointCalls(checkpoints, checkpointsOff),
    };
  } catch (e) {
    await release();
    await started.memory?.stop().catch(() => {});
    await sink.close().catch(() => {});
    throw e;
  }
}
