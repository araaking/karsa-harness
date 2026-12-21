// Shared wiring for `chat`, `run`, `web`, `telegram` and `acp`: config -> LLM -> session folder ->
// memory -> tools -> gate -> agent. `openSession` only composes the focused factories in
// `session-*.ts`; front-ends that need the whole lifecycle (review, close) use `createSessionHost`.

import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  configPath, DEFAULT_MODE, DEFAULT_SUBAGENT, loadConfig, MODES, permissionsPath, resolveHome,
  sessionDir, sessionOutputsDir, type Config, type PermissionMode, type SessionModeName, type SubagentConfig,
} from "../config";
import { createFileStateStore, type Agent } from "../core";
import { costOf } from "../llm";
import { createMemoryProvider, defaultMemoryProviderName, startMemory, type MemoryProvider, type MemorySession } from "../memory";
import { createAskUserTool, createLiveGroups, createTools, liveBashGroups } from "../tools";
import type { McpTools } from "../mcp";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { imageByteLimitForConfig } from "./llm";
import { connectConfiguredMcpServers } from "./mcp-config";
import { createSubagentTool, SUBAGENT_TOOL, type RunSubagent } from "./subagent";
import { checkpointsOffError, createCheckpointController } from "./session-checkpoints";
import { buildCompactionSummarizer, resolveCompactionLlm } from "./session-compaction";
import { buildSessionSystem, createContextProviderSet } from "./session-context";
import { resolveApiKey, secretEnvNames, shellBaseEnv } from "./session-env";
import { buildSessionGate } from "./session-gate";
import { buildMainAgent } from "./session-agent";
import { resolveModelInfo } from "./session-models";
import { buildLlmChain, buildVariantLlmConfig } from "./session-llm";
import { buildReviewKit, resolveReviewLlm } from "./session-review";
import { buildSubagentRunner } from "./session-subagent";
import { createToolsetBuilder, describeToolCall, resolveFolderTrust } from "./session-toolset";
import { buildVerifyHook } from "./session-verify";
import type { LoadedConfig, Session, SessionOptions } from "./session-types";

export type { LoadedConfig, Session, SessionOptions } from "./session-types";
export { resolveApiKey, secretEnvNames, shellBaseEnv } from "./session-env";
export { buildVariantLlmConfig } from "./session-llm";
export { filterToolsForMode } from "./session-toolset";

/** Loads `config.toml` from the Karsa home. A missing or invalid file becomes a `CliError`. */
export async function loadCliConfig(deps: CliDeps): Promise<LoadedConfig> {
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const path = configPath(home);
  try {
    const config = await loadConfig(path, { defaultMemoryProvider: defaultMemoryProviderName });
    return { config, home, path };
  } catch (e) {
    throw new CliError(errorMessage(e));
  }
}

export function makeMemoryProvider(deps: CliDeps, config: Config): MemoryProvider {
  const name = config.memory.provider;
  const settings = config.memory.settings[name] ?? {};
  try {
    return (deps.createMemoryProvider ?? createMemoryProvider)(name, settings);
  } catch (e) {
    throw new CliError(errorMessage(e));
  }
}

/** Validates a `--mode` flag value; `undefined` stays undefined (config default applies). */
export function parseSessionMode(value: string | undefined): SessionModeName | undefined {
  if (value === undefined) return undefined;
  if (!(MODES as readonly string[]).includes(value)) {
    throw new CliError(`--mode must be one of: ${MODES.join(", ")} (got "${value}").`, 2);
  }
  return value as SessionModeName;
}

export async function openSession(opts: SessionOptions): Promise<Session> {
  const { deps, loaded, onWarning } = opts;
  const { config, home } = loaded;
  const cwd = opts.cwd ?? deps.cwd;

  const resume = opts.resume;
  const sessionId = resume ? resume.replay.header.id : (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = resume ? resume.dir : sessionDir(home, cwd, sessionId, deps.now());
  // Opaque, stable affinity key per session so Vercel AI Gateway pins requests to the warm cache worker.
  const sessionAffinity = `karsa_${createHash("sha256").update(`${cwd}\0${sessionId}`).digest("hex").slice(0, 24)}`;

  const hiddenEnv = secretEnvNames(config);
  const apiKey = resolveApiKey(config, deps.env);
  const chain = buildLlmChain({ config, deps, apiKey, sessionAffinity, onWarning });
  const { llm, primary, buildClient, wrapFallbacks } = chain;
  const model = opts.model ?? config.llm.model;
  const subagentCfg: SubagentConfig = config.subagent ?? { ...DEFAULT_SUBAGENT };
  let currentMode: SessionModeName = opts.sessionMode ?? config.mode?.default ?? DEFAULT_MODE.default;
  let currentPermissionMode: PermissionMode = opts.allowAll
    ? "auto"
    : (opts.permissionMode ?? config.permissions.defaultMode ?? "ask");
  let planMode = false;

  let memory: MemorySession | undefined;
  let configuredMcp: McpTools | undefined;
  try {
    const provider = makeMemoryProvider(deps, config);
    const trust = resolveFolderTrust({ cwd, home, deps, onWarning });
    // Overlap memory subprocess spawn, MCP server handshakes, and model registry load.
    const [memRes, mcpRes, modelRes] = await Promise.allSettled([
      startMemory(provider, { cwd, sessionId, onWarning }, onWarning),
      connectConfiguredMcpServers({ config, cwd, trust, env: deps.env, hiddenEnv, onWarning }),
      resolveModelInfo({ config, home, deps, model, onWarning }),
    ]);
    if (memRes.status === "fulfilled") memory = memRes.value;
    if (mcpRes.status === "fulfilled") configuredMcp = mcpRes.value;
    if (memRes.status === "rejected") throw memRes.reason;
    if (mcpRes.status === "rejected") throw mcpRes.reason;
    if (modelRes.status === "rejected") throw modelRes.reason;
    const memorySession = memRes.value;
    const mcpSession = mcpRes.value;
    const { windowOf, overrides, contextWindow } = modelRes.value;

    // `cmd &` process groups of this session: killed in stop() and, via the parent, at process exit.
    const bashGroups = createLiveGroups({ parent: liveBashGroups });
    const created = createTools({
      cwd,
      outputsDir: sessionOutputsDir(dir),
      bash: {
        ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
        timeoutS: config.bash.timeoutS,
        maxTimeoutS: config.bash.maxTimeoutS,
        envPassthrough: config.bash.envPassthrough,
        onWarning,
        liveGroups: bashGroups,
      },
      baseEnv: shellBaseEnv(deps.env, hiddenEnv),
      ...(resume ? { resumeMessages: resume.replay.messages } : {}),
      fileState: opts.fileState ?? createFileStateStore(), // per session; empty again after a resume
      maxImageBytes: imageByteLimitForConfig(config),
    });
    const overridesByName = new Map((opts.toolOverrides ?? []).map((t) => [t.name, t]));
    const base = created.map((t) => overridesByName.get(t.name) ?? t);

    // The subagent tool exists before the gate (so it is a known tool) but its runner is wired
    // after the gate and the system prompt exist.
    let runSubagentImpl: RunSubagent | undefined;
    const subagentTool = subagentCfg.enabled
      ? createSubagentTool((prompt, signal) =>
          runSubagentImpl
            ? runSubagentImpl(prompt, signal)
            : Promise.reject(new Error("the subagent runner is not wired yet")),
        )
      : undefined;

    const toolsetBuilder = createToolsetBuilder({
      config, home, cwd, platform: deps.platform, projectTrusted: trust.trusted, base,
      memoryTools: memorySession.tools, extraTools: [...mcpSession.tools, ...(opts.askUser ? [createAskUserTool(opts.askUser)] : []), ...(opts.extraTools ?? [])],
      subagentTool, subagentToolName: SUBAGENT_TOOL, onWarning,
    });
    let toolset = toolsetBuilder.buildToolset(currentMode);

    // Shadow-git checkpoints at every prompt start when enabled (`chat`); `KARSA_NO_CHECKPOINTS=1` opts out.
    const checkpointsOff = deps.env.KARSA_NO_CHECKPOINTS === "1";
    const checkpoints =
      opts.checkpoints === true && !checkpointsOff
        ? createCheckpointController({ home, sessionId, cwd, onWarning })
        : undefined;

    const gate = buildSessionGate({
      cwd, additionalCwds: opts.additionalCwds, mode: opts.mode, ask: opts.ask, rules: config.permissions.rules,
      allow: opts.allow, allowAll: opts.allowAll, rulesPath: permissionsPath(home, cwd), platform: deps.platform,
      tools: toolset.all, memoryTools: memorySession.tools, skillsEnabled: toolset.skills !== undefined,
      gateObserver: opts.gateObserver, checkpoints, isPlanMode: () => planMode,
      getPermissionMode: () => currentPermissionMode, onWarning,
    });
    const providersFor = createContextProviderSet({
      cwd, additionalCwds: opts.additionalCwds, shellPath: config.bash.shell, env: deps.env, now: deps.now,
      platform: deps.platform, projectTrusted: trust.trusted, memoryProvider: memorySession.contextProvider,
    });
    const agentRef: { agent?: Agent } = {};

    const priced = (usage: Parameters<typeof costOf>[1]) => costOf(agentRef.agent?.model ?? model, usage, overrides);

    const system = buildSessionSystem({
      systemPrompt: opts.systemPrompt,
      memoryGuidance: memorySession.guidance,
      skills: toolset.skills !== undefined,
    });
    // Structured compaction summarizer on the main model (opt out with [compaction] llm = false).
    const compactWith =
      config.compaction?.llmSummary === false
        ? undefined
        : buildCompactionSummarizer(resolveCompactionLlm({ config, chain, apiKey, mainModel: () => agentRef.agent?.model ?? model }));
    const verifyHook = buildVerifyHook({
      config, cwd, deps, hiddenEnv, trust, clientDelegatedFs: opts.clientDelegatedFs === true, onWarning,
    });
    runSubagentImpl = buildSubagentRunner({
      config, subagent: subagentCfg, sessionId, cwd, system, parent: () => agentRef.agent, defaultModel: model,
      mainLlm: llm, primaryLlm: primary, wrapFallbacks,
      clientForModel: (m) => buildClient(buildVariantLlmConfig(config.llm, { model: m }), apiKey),
      windowOf, childTools: () => toolset.childTools, mode: () => currentMode, gate: () => gate,
      afterToolCall: verifyHook, compactWith, priceOverrides: overrides, now: deps.now, onPlan: opts.onPlan, onWarning,
    });
    let activeProviders = providersFor(toolset.skills);
    const agent = buildMainAgent({
      llm, model, system, compactWith, tools: toolset.offered, sessionId, dir, cwd, config, contextWindow,
      mode: currentMode, explicitMode: opts.sessionMode !== undefined, gate, checkpoints, verifyHook,
      memory: memorySession, providers: activeProviders, priceOverrides: overrides, now: deps.now, onWarning, resume,
    });
    agentRef.agent = agent;

    const readTool = base.find((t) => t.name === "read");
    if (!readTool) throw new Error("internal: the read tool is missing");
    const reviewKit = buildReviewKit({
      config,
      home,
      cwd,
      dir,
      sessionId,
      system,
      review: resolveReviewLlm({
        config, deps, mainLlm: llm, primaryLlm: primary, wrapFallbacks,
        model, contextWindow, apiKey, buildClient, windowOf, onWarning,
      }),
      readTool,
      skillTools: toolset.skills?.tools ?? [],
      memoryTools: memorySession.tools,
      platform: deps.platform,
      priceOverrides: overrides,
      now: deps.now,
      onWarning,
    });

    let stopped = false;
    return {
      agent,
      sessionId,
      dir,
      get model() {
        return agent.model; // live: ACP set_model switches the agent's model
      },
      get mode() { return currentMode; },
      get planMode() { return planMode; },
      setPlanMode(on: boolean) { planMode = on; },
      get permissionMode() { return currentPermissionMode; },
      setPermissionMode(next: PermissionMode) { currentPermissionMode = next; },
      setMode(next: SessionModeName) {
        currentMode = next;
        // A live switch is explicit: standard is sequential even if the config enabled parallel.
        agent.setParallelTools(next === "parallel");
        // Tool set recomputed purely for the new mode (skills rebuilt so `tools:` conditions follow).
        toolset = toolsetBuilder.buildToolset(next);
        agent.setTools(toolset.offered);
        if (toolset.skills) {
          activeProviders = providersFor(toolset.skills);
          agent.setContextProviders(activeProviders);
          reviewKit.skillTools = toolset.skills.tools;
        }
      },
      config,
      contextWindow,
      windowOf,
      memory: memorySession,
      get tools() {
        return toolset.all;
      },
      get skills() {
        return toolset.skills;
      },
      reviewKit,
      resumedMessages: resume ? resume.replay.messages.length : 0,
      costOf: priced,
      describe: (name, args) => describeToolCall(toolset.all, name, args),
      async stop() {
        if (stopped) return;
        stopped = true;
        bashGroups.killAll();
        await configuredMcp?.stop();
        try {
          await memorySession.stop();
        } catch (e) {
          onWarning(`memory stop failed: ${errorMessage(e)}`);
        }
      },
      listCheckpoints: async () => (checkpoints ? checkpoints.list() : []),
      undo: async () => {
        if (!checkpoints) throw checkpointsOffError(checkpointsOff);
        return checkpoints.undo();
      },
    };
  } catch (e) {
    // Do not leave a started memory session (and its child process) behind.
    await configuredMcp?.stop().catch(() => {});
    if (memory) await memory.stop().catch(() => {});
    throw e;
  }
}
