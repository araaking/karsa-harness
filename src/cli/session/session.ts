// Shared wiring for `chat`, `run`, `web`, `telegram` and `acp`: config -> LLM -> session folder ->
// memory -> tools -> gate -> agent. `openSession` only composes the focused factories in
// `session-*.ts`; front-ends that need the whole lifecycle (review, close) use `createSessionHost`.

import { createHash, randomUUID } from "node:crypto";
import {
  cleartextWarnings, inheritedKeyWarnings, DEFAULT_SUBAGENT, sessionDir, sessionLogPath, sessionOutputsDir,
  userInstructionsPath, type SessionModeName, type SubagentConfig,
} from "../../config";
import { createFileSink, type Agent, type FileSink, type SecretRedactor } from "../../core";
import { onKernelFailure } from "../../shared/kernel-status";
import { applySessionRetention, createSpillCap } from "./session-housekeeping";
import { createSessionShell, type SessionShell } from "./session-shell";
import { makeMemoryProvider } from "./config-loader";
import { CliError, errorMessage } from "../deps";
import type { ReviewKit } from "./review";
import { checkpointCalls, createSessionCheckpoints } from "./session-checkpoints";
import { buildCompactionSummarizer, resolveCompactionLlm } from "./session-compaction";
import { buildSessionSystem, createContextProviderSet } from "./session-context";
import { createCompactionFlush } from "./session-flush";
import { createSessionRedactor, resolveApiKey, secretEnvNames } from "./session-env";
import { buildGateSet } from "./session-gate";
import { resumedWithOutsideText } from "./outside-text";
import { buildMainAgent, followAgentEvents } from "./session-agent";
import { isKnownModel } from "./model-switch";
import { buildLlmChain, buildVariantLlmConfig } from "./session-llm";
import { createProviderSwitch, restoredModel } from "./session-providers";
import { buildReviewKit, createReviewFollow, resolveReviewLlm } from "./session-review";
import { buildSubagentRunner } from "./session-subagent";
import { describeToolCall, resolveFolderTrust } from "./session-toolset";
import { buildStopGate } from "./session-stop-gate";
import { createSessionDelegation } from "./session-delegation";
import { createSessionModes } from "./session-modes";
import { createSessionSpend } from "./session-spend";
import { engineKindFor } from "./engine-select";
import { startSessionServices, stopMcpServers, type StartedServices } from "./session-startup";
import { createSessionStop } from "./session-teardown";
import { buildToolHooks } from "./session-tool-hooks";
import { buildBaseTools, buildSessionToolset } from "./session-tools";
import type { Session, SessionOptions } from "./session-types";

export type { LoadedConfig, Session, SessionOptions } from "./session-types";
export { resolveApiKey, secretEnvNames, shellBaseEnv } from "./session-env";
export { buildVariantLlmConfig } from "./session-llm";
export { filterToolsForMode } from "./session-toolset";

// `resume` (the whole parsed log) is apart from `opts`, which closures hold for the session's life.
export async function openSession({ resume, ...opts }: SessionOptions): Promise<Session> {
  const { deps, loaded, onWarning } = opts;
  const { config, home } = loaded;
  const cwd = opts.cwd ?? deps.cwd;

  const engine = engineKindFor({ flag: opts.engine, stored: resume?.replay.header, config });
  if (engine !== "karsa") return (await import("./external-session")).openExternalSession({ ...opts, resume }, engine);
  const sessionId = resume ? resume.replay.header.id : (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = resume ? resume.dir : sessionDir(home, cwd, sessionId, deps.now());
  // Opaque, stable affinity key per session so Vercel AI Gateway pins requests to the warm cache worker.
  const sessionAffinity = `karsa_${createHash("sha256").update(`${cwd}\0${sessionId}`).digest("hex").slice(0, 24)}`;

  const hiddenEnv = secretEnvNames(config);
  const apiKey = resolveApiKey(config, deps.env);
  const redactorRef: { redactor?: SecretRedactor | undefined } = {};
  const agentRef: { agent?: Agent } = {};
  const chain = buildLlmChain({
    config,
    deps,
    apiKey,
    sessionAffinity,
    home,
    sessionId,
    redact: (text) => redactorRef.redactor?.redact(text) ?? text,
    onWarning,
    marked: resume?.replay.messages.some((m) => m.content.some((c) => "origin" in c)) === true,
  });
  for (const warning of [...cleartextWarnings(config), ...inheritedKeyWarnings(config)]) onWarning(warning);
  const { buildClient, wrapFallbacks } = chain;
  const providers = createProviderSwitch({ config, env: deps.env, chain, running: () => agentRef.agent?.running === true });
  const { llm, primary } = providers;
  const restored = opts.model === undefined ? restoredModel(providers, config, deps.env, resume?.replay.modelSwitch, onWarning) : undefined;
  const modes = createSessionModes(config, opts, providers, restored);
  const { model, providerId } = modes.start();
  providers.use(providerId, model);
  let lastSwitch = resume?.replay.modelSwitch;
  const subagentCfg: SubagentConfig = config.subagent ?? { ...DEFAULT_SUBAGENT };

  const started: StartedServices = {};
  const sink: FileSink = createFileSink(sessionLogPath(dir), { durability: config.sessions?.durability });
  let shell: SessionShell | undefined;
  const ignoreKernels = onKernelFailure(onWarning);
  try {
    // A resumed log that another process is writing must be refused now: its entries would be lost.
    if (resume) {
      try {
        await sink.ensureWritable();
      } catch (e) {
        throw new CliError(errorMessage(e));
      }
    }
    applySessionRetention({ config, home, dir, now: deps.now, onWarning });
    const provider = makeMemoryProvider(deps, config);
    const trust = resolveFolderTrust({ cwd, home, deps, onWarning });
    const outputsDir = sessionOutputsDir(dir);
    const capSpill = createSpillCap(config, outputsDir);
    const takenNames = (opts.extraTools ?? []).map((t) => t.name);
    const { memorySession, mcpSession, extraMcp, modelInfo } = await startSessionServices({
      opts, provider, cwd, sessionId, model, trust, hiddenEnv, outputsDir, takenNames, started,
    });
    const { windowOf, overrides, contextWindow } = modelInfo;

    // Process groups, background jobs, OS sandbox and emergency stop.
    shell = createSessionShell({ config, cwd, home, deps, onWarning, serverTools: memorySession.tools.map((t) => t.name) });
    const tools = buildBaseTools({
      config, cwd, outputsDir, env: deps.env, hiddenEnv, shellBash: shell.bash,
      resumeMessages: resume?.replay.messages, model, toolOverrides: opts.toolOverrides, onWarning,
      fullDiffPreview: opts.fullDiffPreview,
    });
    // Secret redactor (F1-11): values registered from configured secret env vars.
    const redactor = createSessionRedactor(config, deps.env, hiddenEnv);
    redactorRef.redactor = redactor;

    const lifecycle = { stopped: false };
    const delegation = createSessionDelegation({
      config: subagentCfg, profiles: { home, cwd, trusted: trust.trusted }, agent: () => agentRef.agent, stopped: () => lifecycle.stopped, onWarning,
    });
    const { pool } = delegation;

    const { mcp, builder: toolsetBuilder } = buildSessionToolset({
      config, home, cwd, sessionId, platform: deps.platform, trust, redactor, tools,
      statusTools: delegation.statusTools, subagentTool: delegation.subagentTool,
      memoryTools: memorySession.tools, mcpSets: [mcpSession, extraMcp], outputsDir, takenNames,
      askUser: opts.askUser, extraTools: opts.extraTools, onWarning,
    });
    let toolset = toolsetBuilder.buildToolset(modes.mode());

    // Shadow-git checkpoints enabled by surface config (default `["chat"]`, F2-02).
    const checkpointsOff = deps.env.KARSA_NO_CHECKPOINTS === "1";
    const activeSurface = opts.surface ?? (opts.mode === "unattended" ? "run" : "chat");
    const checkpoints = createSessionCheckpoints({
      config, env: deps.env, home, sessionId, cwd, surface: activeSurface, forced: opts.checkpoints === true,
      agent: () => agentRef.agent, onWarning,
    });

    let repoConfigTouched = opts.repoConfigTouched === true;
    const { userHooks, gate, unattendedGate, worktreeHooks } = buildGateSet({
      opts, config, home, cwd, deps, hiddenEnv, trust, tools: toolset.all, memoryTools: memorySession.tools,
      skillsEnabled: toolset.skills !== undefined, checkpoints, shell, customMode: modes.customMode,
      isPlanMode: modes.planMode, getPermissionMode: modes.permissionMode, onWarning,
      onRepoConfigTouched: () => { repoConfigTouched = true; },
      outsideText: { seen: resume !== undefined && resumedWithOutsideText(resume.entries) },
    });
    const providersFor = createContextProviderSet({
      cwd, additionalCwds: opts.additionalCwds, shellPath: config.bash.shell, env: deps.env, now: deps.now,
      platform: deps.platform, projectTrusted: trust.trusted, instructions: config.instructions,
      userInstructionsFile: userInstructionsPath(home), homedir: deps.homedir,
      memoryProvider: memorySession.contextProvider,
    });

    const system = buildSessionSystem({
      systemPrompt: opts.systemPrompt,
      memoryGuidance: memorySession.guidance,
      skills: toolset.skills !== undefined,
    });
    // Structured compaction summarizer on the main model (opt out with [compaction] llm = false).
    const compactWith =
      config.compaction?.llmSummary === false
        ? undefined
        : buildCompactionSummarizer(
            resolveCompactionLlm({ config, chain: { ...chain, llm, primary }, apiKey, mainModel: () => agentRef.agent?.model ?? model }),
          );
    const hooks = buildToolHooks({
      config, cwd, deps, hiddenEnv, trust, clientDelegatedFs: opts.clientDelegatedFs === true,
      fileState: tools.fileState, parallel: modes.parallelTools, halted: shell.halted, confine: shell.confine, gate,
      postTool: userHooks?.postTool, onWarning,
    });
    const spend = createSessionSpend({
      limits: config.limits, home, sessionId, surface: activeSurface, priceOverrides: overrides, model,
      agent: () => agentRef.agent, now: deps.now, onWarning,
      ...(providers.slots.length > 1 ? { provider: () => providers.current().id } : {}),
    });
    delegation.wire(buildSubagentRunner({
      config, subagent: subagentCfg, home, sessionDir: dir, outputsDir, trusted: trust.trusted,
      sessionId, cwd, system, parent: () => agentRef.agent, defaultModel: model,
      // A child keeps the provider it was started on.
      get mainLlm() { return providers.active().chain; },
      get primaryLlm() { return providers.active().client; },
      wrapFallbacks,
      clientForModel: (m) => buildClient(buildVariantLlmConfig(config.llm, { model: m }), apiKey),
      windowOf, childTools: () => toolset.childTools, memoryToolNames: new Set(memorySession.tools.map((t) => t.name)),
      ownFileTools: tools.ownFileTools, mode: modes.mode, gate: () => gate, unattendedGate: () => unattendedGate,
      worktreeHooks, postTool: userHooks?.postTool, redactor, streamRules: hooks.streamRules, maxWallS: opts.maxWallS,
      platform: deps.platform, homedir: deps.homedir, overSpendCap: spend.overCapWith,
      verifyHook: hooks.verify.afterToolCall, pathRules: hooks.pathRules, batches: hooks.batches, compactWith,
      priceOverrides: overrides, now: deps.now, onPlan: opts.onPlan, onWarning,
    }));
    const beforeStop = buildStopGate({
      config: config.stopGate, messages: () => agentRef.agent?.messages ?? [], verifyFailure: hooks.verify.lastFailure,
      userStop: userHooks?.stop, isPlanMode: modes.planMode,
    });
    const reviewKitRef: { kit?: ReviewKit } = {};
    const beforeCompaction = createCompactionFlush({
      config: config.review,
      memoryTools: memorySession.tools,
      agent: () => agentRef.agent,
      kit: () => reviewKitRef.kit,
      notice: onWarning,
    });
    let activeProviders = providersFor(toolset.skills);
    const agent = buildMainAgent({
      llm, model, providerId, system: modes.system(system), maxTurns: modes.maxTurns(), compactWith, tools: toolset.offered, sessionId, cwd, config, contextWindow,
      mode: modes.mode(), explicitMode: opts.sessionMode !== undefined, gate: hooks.gate, checkpoints,
      afterToolCall: hooks.afterToolCall,
      memory: memorySession, providers: activeProviders, priceOverrides: overrides, now: deps.now, onWarning, resume,
      sink,
      ...(beforeCompaction ? { beforeCompaction } : {}),
      ...(beforeStop ? { beforeStop } : {}),
      ...(userHooks ? { onSessionStart: userHooks.sessionStart } : {}),
      ...(redactor ? { redactor } : {}),
      ...(hooks.streamRules.length > 0 ? { streamRules: hooks.streamRules } : {}),
      ...(opts.maxWallS !== undefined ? { maxWallS: opts.maxWallS } : {}),
      spendCheck: spend.spendCheck,
    });
    agentRef.agent = agent;
    spend.follow(agent);
    const historyRewritten = followAgentEvents({
      agent, batches: hooks.batches, resetInjected: hooks.reset, capSpill, checkpoints, pool, onWarning,
    });

    const readTool = tools.ownFileTools().find((t) => t.name === "read");
    if (!readTool) throw new Error("internal: the read tool is missing");
    const reviewKit = buildReviewKit({
      config,
      home,
      cwd,
      dir,
      sessionId,
      system,
      review: resolveReviewLlm({
        config, deps, mainLlm: providers.active().chain, primaryLlm: providers.active().client, wrapFallbacks,
        model, contextWindow, apiKey, buildClient, bind: chain.bind, windowOf, onWarning,
      }),
      readTool,
      skillTools: toolset.skills?.tools ?? [],
      memoryTools: memorySession.tools,
      platform: deps.platform,
      priceOverrides: overrides,
      now: deps.now,
      onWarning,
      spend: spend.meter,
    });
    reviewKitRef.kit = reviewKit;
    const primaryModel = providers.current().primary ? model : config.llm.model;
    const followReview = createReviewFollow({ kit: reviewKit, config, providers, model: () => agent.model, primaryModel, windowOf });
    const stop = createSessionStop({
      lifecycle, pool, shell, stopMcp: () => stopMcpServers(started), memory: memorySession, agent, checkpoints,
      flushSpend: spend.flush, capSpill, ignoreKernels, onWarning,
    });

    return {
      agent,
      native: agent,
      engine: { kind: "karsa", label: "Karsa" },
      sessionId,
      dir,
      trust,
      get model() {
        return agent.model; // live: ACP set_model switches the agent's model
      },
      get mode() { return modes.mode(); },
      get planMode() { return modes.planMode(); },
      checkpointing: checkpoints !== undefined,
      historyRewritten,
      setPlanMode: modes.setPlanMode,
      get permissionMode() { return modes.permissionMode(); },
      get repoConfigTouched() { return repoConfigTouched; },
      setPermissionMode: modes.setPermissionMode,
      setMode(next: SessionModeName) {
        modes.checkMode(next);
        modes.switchMode(next);
        modes.apply(agent, system, windowOf);
        followReview();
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
      knowsModel: (id) => isKnownModel(config, id, windowOf, overrides),
      providers,
      modelChoice: () => lastSwitch,
      setModel(id, provider) {
        const slot = provider === undefined ? providers.slotFor(id) : providers.check(provider);
        modes.useModel(agent, { model: id, providerId: slot.id }, windowOf);
        followReview();
        lastSwitch = { model: id, provider: { id: slot.id, name: slot.name } };
        void agent.logModelSwitch(lastSwitch);
      },
      memory: memorySession,
      get tools() {
        return toolset.all;
      },
      get skills() {
        return toolset.skills;
      },
      reviewKit,
      resumedMessages: resume ? resume.replay.messages.length : 0,
      costOf: spend.priced,
      ...(mcp.prompts ? { mcpPrompts: mcp.prompts } : {}),
      overSpendCap: () => spend.overSpendCap(agent.model),
      recordSpend: spend.record,
      flushSpend: spend.flush,
      describe: (name, args) => describeToolCall(toolset.all, name, args),
      stop,
      ...checkpointCalls(checkpoints, checkpointsOff),
    };
  } catch (e) {
    // Do not leave a started memory session (and its child process) behind.
    ignoreKernels();
    await shell?.close();
    await stopMcpServers(started);
    if (started.memory) await started.memory.stop().catch(() => {});
    await sink.close().catch(() => {});
    throw e;
  }
}
