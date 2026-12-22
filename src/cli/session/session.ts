// Shared wiring for `chat`, `run`, `web`, `telegram` and `acp`: config -> LLM -> session folder ->
// memory -> tools -> gate -> agent. `openSession` only composes the focused factories in
// `session-*.ts`; front-ends that need the whole lifecycle (review, close) use `createSessionHost`.

import { createHash, randomUUID } from "node:crypto";
import {
  cleartextWarnings, inheritedKeyWarnings, DEFAULT_MODE, DEFAULT_SUBAGENT, mcpNeutralDir, permissionsPath,
  sessionDir, sessionLogPath, sessionOutputsDir, type PermissionMode, type SessionModeName, type SubagentConfig,
} from "../../config";
import { createFileSink, createFileStateStore, type Agent, type FileSink, type FileStateStore, type Tool } from "../../core";
import { costOf } from "../../llm";
import { startMemory, type MemorySession } from "../../memory";
import { createPathRules } from "../../prompt";
import { createLiveGroups, liveBashGroups } from "../../shared/live-groups";
import { createAskUserTool, createFileTools, createTools } from "../../tools";
import type { McpTools } from "../../mcp";
import { composeAfterToolCall } from "./after-tool";
import { makeMemoryProvider } from "./config-loader";
import { CliError, errorMessage } from "../deps";
import { imageByteLimitForConfig } from "./llm";
import { connectConfiguredMcpServers } from "./mcp-config";
import { createSubagentTool, SUBAGENT_TOOL, type RunSubagent } from "./subagent";
import { checkpointsOffError, createCheckpointController } from "./session-checkpoints";
import { buildCompactionSummarizer, resolveCompactionLlm } from "./session-compaction";
import { buildSessionSystem, createContextProviderSet } from "./session-context";
import { createSpendMeter, type CapCheck } from "../store/spend";
import { resolveApiKey, secretEnvNames, shellBaseEnv } from "./session-env";
import { buildSessionGate } from "./session-gate";
import { buildMainAgent } from "./session-agent";
import { resolveModelInfo } from "./session-models";
import { buildLlmChain, buildVariantLlmConfig } from "./session-llm";
import { buildReviewKit, resolveReviewLlm } from "./session-review";
import { buildSubagentRunner } from "./session-subagent";
import { createToolsetBuilder, describeToolCall, resolveFolderTrust } from "./session-toolset";
import { buildVerifyHook } from "./session-verify";
import { createEditBatches } from "./verify";
import type { Session, SessionOptions } from "./session-types";

export type { LoadedConfig, Session, SessionOptions } from "./session-types";
export { resolveApiKey, secretEnvNames, shellBaseEnv } from "./session-env";
export { buildVariantLlmConfig } from "./session-llm";
export { filterToolsForMode } from "./session-toolset";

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
  for (const warning of [...cleartextWarnings(config), ...inheritedKeyWarnings(config)]) onWarning(warning);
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
  let extraMcp: McpTools | undefined;
  const stopMcp = async (): Promise<void> => {
    await Promise.all([configuredMcp?.stop().catch(() => {}), extraMcp?.stop().catch(() => {})]);
  };
  const sink: FileSink = createFileSink(sessionLogPath(dir));
  try {
    // A resumed log that another process is writing must be refused now: its entries would be lost.
    if (resume) {
      try {
        await sink.ensureWritable();
      } catch (e) {
        throw new CliError(errorMessage(e));
      }
    }
    const provider = makeMemoryProvider(deps, config);
    const trust = resolveFolderTrust({ cwd, home, deps, onWarning });
    const outputsDir = sessionOutputsDir(dir);
    const takenNames = (opts.extraTools ?? []).map((t) => t.name);
    // Overlap memory subprocess spawn, MCP server handshakes, and model registry load.
    const [memRes, mcpRes, modelRes, extraRes] = await Promise.allSettled([
      startMemory(
        provider,
        { cwd, sessionId, onWarning, env: deps.env, folders: { trusted: trust.trusted, neutralDir: mcpNeutralDir(home) } },
        onWarning,
      ),
      connectConfiguredMcpServers({
        config, cwd, home, trust, env: deps.env, hiddenEnv, onWarning,
        outputsDir, maxImageBytes: imageByteLimitForConfig(config), takenNames,
      }),
      resolveModelInfo({ config, home, deps, model, onWarning }),
      opts.connectExtraMcp?.({ outputsDir, takenNames }),
    ]);
    if (memRes.status === "fulfilled") memory = memRes.value;
    if (mcpRes.status === "fulfilled") configuredMcp = mcpRes.value;
    if (extraRes.status === "fulfilled") extraMcp = extraRes.value;
    if (memRes.status === "rejected") throw memRes.reason;
    if (mcpRes.status === "rejected") throw mcpRes.reason;
    if (modelRes.status === "rejected") throw modelRes.reason;
    if (extraRes.status === "rejected") throw extraRes.reason;
    const memorySession = memRes.value;
    const mcpSession = mcpRes.value;
    const { windowOf, overrides, contextWindow } = modelRes.value;

    // `cmd &` process groups of this session: killed in stop() and, via the parent, at process exit.
    const bashGroups = createLiveGroups({ parent: liveBashGroups });
    // Each agent has its own record of what it has read (edit/write check it): the main one here, and a
    // new one for every other agent, whose history is not the main one's.
    const overridesFor = (fileState: FileStateStore) => new Map((opts.toolOverrides?.(fileState) ?? []).map((t) => [t.name, t]));
    const fileState = createFileStateStore(); // empty again after a resume
    const created = createTools({
      cwd,
      outputsDir,
      bash: {
        ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
        timeoutS: config.bash.timeoutS,
        maxTimeoutS: config.bash.maxTimeoutS,
        envPassthrough: config.bash.envPassthrough,
        condense: config.bash.condense,
        onWarning,
        liveGroups: bashGroups,
      },
      baseEnv: shellBaseEnv(deps.env, hiddenEnv),
      ...(resume ? { resumeMessages: resume.replay.messages } : {}),
      fileState,
      maxImageBytes: imageByteLimitForConfig(config),
    });
    const delegated = overridesFor(fileState);
    const base = created.map((t) => delegated.get(t.name) ?? t);
    const ownFileTools = (): Tool[] => {
      const own = createFileStateStore();
      const replaced = overridesFor(own);
      return createFileTools({ cwd, outputsDir, fileState: own, maxImageBytes: imageByteLimitForConfig(config) }).map(
        (t) => replaced.get(t.name) ?? t,
      );
    };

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

    // Both sets of servers connected at once, so a name can only clash now.
    const names = new Set([...takenNames, ...mcpSession.tools.map((t) => t.name)]);
    const extraMcpTools = (extraMcp?.tools ?? []).filter((t) => {
      if (!names.has(t.name)) return names.add(t.name), true;
      onWarning(`MCP tool "${t.name}" was skipped: the session already has a tool with that name.`);
      return false;
    });
    const toolsetBuilder = createToolsetBuilder({
      config, home, cwd, platform: deps.platform, projectTrusted: trust.trusted, base,
      memoryTools: memorySession.tools, extraTools: [...mcpSession.tools, ...extraMcpTools, ...(opts.askUser ? [createAskUserTool(opts.askUser)] : []), ...(opts.extraTools ?? [])],
      subagentTool, subagentToolName: SUBAGENT_TOOL, onWarning,
    });
    let toolset = toolsetBuilder.buildToolset(currentMode);

    // Shadow-git checkpoints at every prompt start when enabled (`chat`); `KARSA_NO_CHECKPOINTS=1` opts out.
    const checkpointsOff = deps.env.KARSA_NO_CHECKPOINTS === "1";
    const checkpoints =
      opts.checkpoints === true && !checkpointsOff
        ? createCheckpointController({ home, sessionId, cwd, env: deps.env, onWarning })
        : undefined;

    const gate = buildSessionGate({
      cwd, additionalCwds: opts.additionalCwds, mode: opts.mode, ask: opts.ask, rules: config.permissions.rules,
      allow: opts.allow, allowAll: opts.allowAll, rulesPath: permissionsPath(home, cwd), platform: deps.platform,
      tools: toolset.all, memoryTools: memorySession.tools, skillsEnabled: toolset.skills !== undefined,
      gateObserver: opts.gateObserver, checkpoints, isPlanMode: () => planMode,
      getPermissionMode: () => currentPermissionMode, folderTrusted: trust.trusted, onWarning,
      instructionNames: config.instructions.files, homedir: deps.homedir,
    });
    const providersFor = createContextProviderSet({
      cwd, additionalCwds: opts.additionalCwds, shellPath: config.bash.shell, env: deps.env, now: deps.now,
      platform: deps.platform, projectTrusted: trust.trusted, instructions: config.instructions, homedir: deps.homedir,
      memoryProvider: memorySession.contextProvider,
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
    const batches = createEditBatches();
    // The same rule as the agent's: an explicit mode wins over `[limits] parallel_tools`.
    let parallelTools =
      currentMode === "parallel" || (opts.sessionMode === undefined && (config.limits.parallelTools ?? false));
    const verifyHook = buildVerifyHook({
      config, cwd, deps, hiddenEnv, trust, clientDelegatedFs: opts.clientDelegatedFs === true, batches,
      parallel: () => parallelTools, onWarning,
    });
    const pathRules = createPathRules({ root: trust.root, cwd, trusted: trust.trusted, onWarning });
    const spend = createSpendMeter({
      home, sessionId, now: deps.now, onWarning,
      surface: opts.surface ?? (opts.mode === "unattended" ? "run" : "chat"),
      caps: { day: config.limits.maxCostUsdPerDay, month: config.limits.maxCostUsdPerMonth },
      priced: (m) => costOf(m, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, overrides) !== undefined,
    });
    // The running prompt's cap check, shared with its sub-agents: their spend is not in the ledger yet.
    let overCap: CapCheck | undefined;
    let ledger: ReturnType<typeof spend.follow> | undefined;
    runSubagentImpl = buildSubagentRunner({
      config, subagent: subagentCfg, sessionId, cwd, system, parent: () => agentRef.agent, defaultModel: model,
      mainLlm: llm, primaryLlm: primary, wrapFallbacks,
      clientForModel: (m) => buildClient(buildVariantLlmConfig(config.llm, { model: m }), apiKey),
      windowOf, childTools: () => toolset.childTools, ownFileTools, mode: () => currentMode, gate: () => gate,
      overSpendCap: (childrenCost) => overCap?.((ledger?.pending() ?? 0) + childrenCost),
      verifyHook, pathRules, batches, compactWith, priceOverrides: overrides, now: deps.now, onPlan: opts.onPlan, onWarning,
    });
    let activeProviders = providersFor(toolset.skills);
    const agent = buildMainAgent({
      llm, model, system, compactWith, tools: toolset.offered, sessionId, cwd, config, contextWindow,
      mode: currentMode, explicitMode: opts.sessionMode !== undefined, gate, checkpoints,
      // Verify is slow: an abort during it drops this hook's whole result, so a rule must not be spent before it.
      afterToolCall: composeAfterToolCall(onWarning, verifyHook, pathRules.afterToolCall),
      memory: memorySession, providers: activeProviders, priceOverrides: overrides, now: deps.now, onWarning, resume,
      sink,
      spendCheck: async () => {
        overCap = await spend.load(agentRef.agent?.model ?? model);
        const check = overCap;
        return check && (() => check(ledger?.pending() ?? 0));
      },
    });
    agentRef.agent = agent;
    ledger = spend.follow(agent, "prompt");
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") batches.note(event.message.content);
      if (event.type === "compaction") pathRules.reset();
    });

    const readTool = ownFileTools().find((t) => t.name === "read");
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
      spend,
    });

    let stopped = false;
    return {
      agent,
      sessionId,
      dir,
      trust,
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
        parallelTools = next === "parallel";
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
      overSpendCap: async () => (await spend.load(agent.model))?.(ledger?.pending() ?? 0),
      recordSpend: (m, usage, cost) => spend.record({ model: m, usage, cost }, "prompt"),
      describe: (name, args) => describeToolCall(toolset.all, name, args),
      async stop() {
        if (stopped) return;
        stopped = true;
        bashGroups.killAll();
        await stopMcp();
        try {
          await memorySession.stop();
        } catch (e) {
          onWarning(`memory stop failed: ${errorMessage(e)}`);
        }
        await agent.close();
        await checkpoints?.settle();
        await ledger?.flush();
      },
      listCheckpoints: async () => (checkpoints ? checkpoints.list() : []),
      undo: async () => {
        if (!checkpoints) throw checkpointsOffError(checkpointsOff);
        return checkpoints.undo();
      },
    };
  } catch (e) {
    // Do not leave a started memory session (and its child process) behind.
    await stopMcp();
    if (memory) await memory.stop().catch(() => {});
    await sink.close().catch(() => {});
    throw e;
  }
}
