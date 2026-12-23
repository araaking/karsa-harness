// Shared wiring for `chat`, `run`, `web`, `telegram` and `acp`: config -> LLM -> session folder ->
// memory -> tools -> gate -> agent. `openSession` only composes the focused factories in
// `session-*.ts`; front-ends that need the whole lifecycle (review, close) use `createSessionHost`.

import { createHash, randomUUID } from "node:crypto";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import {
  cleartextWarnings, inheritedKeyWarnings, DEFAULT_MODE, DEFAULT_SUBAGENT, mcpNeutralDir, permissionsPath,
  sessionDir, sessionLogPath, sessionOutputsDir, userInstructionsPath, type PermissionMode, type SessionModeName,
  type SubagentConfig, type ToolGroup,
} from "../../config";
import {
  compileStreamRules, createFileSink, createFileStateStore, createSecretRedactor, createStopGateChain,
  type Agent, type FileSink, type FileStateStore, type Hooks, type Tool, type ToolCallInfo,
} from "../../core";
import { costOf } from "../../llm";
import { startMemory, type MemorySession } from "../../memory";
import { createNestedInstructionsHook, createPathRules } from "../../prompt";
import { createLiveGroups, liveBashGroups } from "../../shared/live-groups";
import { detectSandbox, sandboxInstallHint } from "../../shared/sandbox";
import {
  createApplyPatchTool, createAskUserTool, createFileTools, createJobManager,
  createTools, createWebFetchTool, createWebSearchTool, todoEntriesFromMessages,
} from "../../tools";
import type { McpTools } from "../../mcp";
import { estopReasonFor } from "../store/estop-store";
import { pruneSpillOutputs } from "../store/session-retention";
import { createCacheMissWatcher } from "../store/trace";
import { composeAfterToolCall } from "./after-tool";
import { createChildPool, createSubagentStatusTool, type ChildPool, type PoolRunResult } from "./child-pool";
import { createUserHooksRunner } from "./user-hooks";
import { makeMemoryProvider } from "./config-loader";
import { CliError, errorMessage } from "../deps";
import { imageByteLimitForConfig } from "./llm";
import { connectConfiguredMcpServers } from "./mcp-config";
import type { ReviewKit } from "./review";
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
import { createHistoryTool, createToolsetBuilder, describeToolCall, resolveFolderTrust } from "./session-toolset";
import { buildVerifyHooks } from "./session-verify";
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
  const redactorRef: { redactor?: ReturnType<typeof createSecretRedactor> } = {};
  const chain = buildLlmChain({
    config,
    deps,
    apiKey,
    sessionAffinity,
    home,
    sessionId,
    redact: (text) => redactorRef.redactor?.redact(text) ?? text,
    onWarning,
  });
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
    // Optional background job manager (F2-06); also needed when `promote_on_timeout` is on.
    const jobManager = config.bash.background || config.bash.promoteOnTimeout
      ? createJobManager({ cwd, maxJobs: config.bash.maxJobs ?? 4, ringKb: config.bash.ringKb ?? 256 })
      : undefined;
    // Optional OS sandbox detection (F2-09).
    let sandboxOpt: { kind: "bwrap" | "seatbelt"; policy: { writable: string[]; masked: string[]; network: boolean } } | { refused: string } | undefined;
    const sandboxMode = config.sandbox?.mode ?? "off";
    if (sandboxMode !== "off") {
      const kind = detectSandbox(deps.platform as NodeJS.Platform, deps.env.PATH ?? "");
      if (kind) {
        const userHome = deps.homedir ?? osHomedir();
        sandboxOpt = {
          kind,
          policy: {
            writable: [cwd, ...(config.sandbox?.extraWritable ?? [])],
            masked: [join(userHome, ".ssh"), join(userHome, ".aws"), join(userHome, ".gnupg"), home],
            network: config.sandbox?.network === true,
          },
        };
      } else if (sandboxMode === "require") {
        sandboxOpt = { refused: `OS sandbox required ([sandbox] mode = "require") but unavailable. ${sandboxInstallHint(deps.platform as NodeJS.Platform)}` };
      } else {
        onWarning(`OS sandbox unavailable ([sandbox] mode = "auto"): running bash unsandboxed. ${sandboxInstallHint(deps.platform as NodeJS.Platform)}`);
      }
    }
    // Each agent has its own record of what it has read (edit/write check it): the main one here, and a
    // new one for every other agent, whose history is not the main one's.
    const overridesFor = (fileState: FileStateStore) => new Map((opts.toolOverrides?.(fileState) ?? []).map((t) => [t.name, t]));
    const fileState = createFileStateStore(); // empty again after a resume
    const editAnchors = config.edit?.anchors === true;
    const diffPreviewLines = config.permissions.diffPreviewLines ?? 200;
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
        ...(jobManager ? { jobManager } : {}),
        ...(config.bash.promoteOnTimeout ? { promoteOnTimeout: true } : {}),
        ...(sandboxOpt ? { sandbox: sandboxOpt } : {}),
      },
      baseEnv: shellBaseEnv(deps.env, hiddenEnv),
      ...(resume ? { resumeMessages: resume.replay.messages } : {}),
      fileState,
      maxImageBytes: imageByteLimitForConfig(config),
      searchBackend: config.search?.backend ?? "builtin",
      diffPreviewLines,
      editAnchors,
    });
    const delegated = overridesFor(fileState);
    const base = created.map((t) => delegated.get(t.name) ?? t);
    // Optional `web_fetch` / `web_search` tools (F2-10).
    const webTools: Tool[] = [];
    if (config.web?.enabled) {
      webTools.push(createWebFetchTool({ maxChars: config.web.maxChars, injectionScan: config.security?.injectionScan === "warn" }));
      if (config.web.search === "searxng" || config.web.search === "brave") {
        const key = config.web.apiKeyEnv ? deps.env[config.web.apiKeyEnv] : undefined;
        webTools.push(
          createWebSearchTool({
            provider: config.web.search,
            ...(config.web.searchUrl ? { searchUrl: config.web.searchUrl } : {}),
            ...(key ? { apiKey: key } : {}),
            maxChars: config.web.maxChars,
            injectionScan: config.security?.injectionScan === "warn",
          }),
        );
      }
    }
    // Optional `apply_patch` tool when model matches `[edit] patch_models` (F2-13).
    const patchModels = config.edit?.patchModels ?? [];
    const patchTools: Tool[] = patchModels.includes(model) || patchModels.includes("*")
      ? [createApplyPatchTool({ cwd, fileState })]
      : [];
    const ownFileTools = (): Tool[] => {
      const own = createFileStateStore();
      const replaced = overridesFor(own);
      const files = createFileTools({ cwd, outputsDir, fileState: own, maxImageBytes: imageByteLimitForConfig(config), diffPreviewLines, editAnchors }).map(
        (t) => replaced.get(t.name) ?? t,
      );
      if (patchTools.length > 0) files.push(createApplyPatchTool({ cwd, fileState: own }));
      return files;
    };

    // Secret redactor (F1-11): values registered from configured secret env vars.
    const redactMode = config.security?.redact ?? "values";
    const redactor = redactMode === "off"
      ? undefined
      : createSecretRedactor({ patterns: redactMode === "values+patterns" });
    if (redactor) {
      for (const name of hiddenEnv) {
        const val = deps.env[name];
        if (val) redactor.register(name, val);
      }
      if (config.web?.apiKeyEnv && deps.env[config.web.apiKeyEnv]) {
        redactor.register(config.web.apiKeyEnv, deps.env[config.web.apiKeyEnv]!);
      }
    }
    redactorRef.redactor = redactor;

    let stopped = false;
    const agentRef: { agent?: Agent } = {};

    // The subagent tool and pool exist before the gate (so they are known tools); the runner is
    // wired after the gate and the system prompt exist.
    let runSubagentImpl: RunSubagent | undefined;
    const pool: ChildPool | undefined = subagentCfg.enabled
      ? createChildPool({
          ...(subagentCfg.maxRunning !== undefined ? { maxRunning: subagentCfg.maxRunning } : {}),
          ...(subagentCfg.maxQueued !== undefined ? { maxQueued: subagentCfg.maxQueued } : {}),
          ...(subagentCfg.maxWakes !== undefined ? { maxWakes: subagentCfg.maxWakes } : {}),
          runTask: async (job): Promise<PoolRunResult> => {
            if (!runSubagentImpl) throw new Error("the subagent runner is not wired yet");
            const out = await runSubagentImpl(job.prompt, job.signal, {
              ...(job.kind !== undefined ? { kind: job.kind } : {}),
              ...(job.agent !== undefined ? { agent: job.agent } : {}),
              ...(job.background ? { background: true } : {}),
              ...(job.onSteer ? { onSteer: job.onSteer } : {}),
            });
            return {
              text: out.text,
              stopReason: out.stopReason,
              ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
              ...(out.resumeId !== undefined ? { resumeId: out.resumeId } : {}),
            };
          },
          onWake(summary) {
            if (stopped) return;
            const a = agentRef.agent;
            if (!a) return;
            void a
              .followUp(`[subagent mailbox] ${summary}\nUse subagent_status (action="wait") to read the result.`)
              .catch((e) => onWarning(`background subagent wake failed: ${errorMessage(e)}`));
          },
        })
      : undefined;
    const subagentTool = subagentCfg.enabled
      ? createSubagentTool(
          (prompt, signal, callOpts) =>
            runSubagentImpl
              ? runSubagentImpl(prompt, signal, callOpts)
              : Promise.reject(new Error("the subagent runner is not wired yet")),
          { ...(pool ? { pool } : {}), allowBackground: subagentCfg.background === true },
        )
      : undefined;
    const subagentStatusTools: Tool[] = pool && subagentCfg.background === true ? [createSubagentStatusTool(pool)] : [];
    const historyTool = createHistoryTool({
      home,
      cwd,
      currentSessionId: sessionId,
      ...(redactor ? { redactor } : {}),
      injectionScan: config.security?.injectionScan === "warn",
    });

    // Both sets of servers connected at once, so a name can only clash now.
    const names = new Set([...takenNames, ...mcpSession.tools.map((t) => t.name)]);
    const extraMcpTools = (extraMcp?.tools ?? []).filter((t) => {
      if (!names.has(t.name)) return names.add(t.name), true;
      onWarning(`MCP tool "${t.name}" was skipped: the session already has a tool with that name.`);
      return false;
    });
    const toolsetBuilder = createToolsetBuilder({
      config, home, cwd, platform: deps.platform, projectTrusted: trust.trusted, base,
      memoryTools: memorySession.tools,
      extraTools: [
        ...webTools,
        ...patchTools,
        ...subagentStatusTools,
        historyTool,
        ...mcpSession.tools,
        ...extraMcpTools,
        ...(opts.askUser ? [createAskUserTool(opts.askUser)] : []),
        ...(opts.extraTools ?? []),
      ],
      subagentTool, subagentToolName: SUBAGENT_TOOL, onWarning,
    });
    let toolset = toolsetBuilder.buildToolset(currentMode);

    // Shadow-git checkpoints enabled by surface config (default `["chat"]`, F2-02).
    const checkpointsOff = deps.env.KARSA_NO_CHECKPOINTS === "1";
    const activeSurface = opts.surface ?? (opts.mode === "unattended" ? "run" : "chat");
    const surfaceEnabled = opts.checkpoints === true || (config.checkpoints?.surfaces?.includes(activeSurface) === true);
    const checkpoints =
      surfaceEnabled && !checkpointsOff
        ? createCheckpointController({
            home,
            sessionId,
            cwd,
            env: deps.env,
            onWarning,
            ...(config.checkpoints?.maxUntrackedMb !== undefined ? { maxUntrackedMb: config.checkpoints.maxUntrackedMb } : {}),
            getLogSeq: () => agentRef.agent?.logSeq ?? 0,
            onCheckpointTaken: async (ref, atSeq) => {
              await agentRef.agent?.recordCheckpoint(ref, atSeq);
            },
          })
        : undefined;

    // User lifecycle hooks (`[[hooks]]`, strictly user config only, F2-08).
    const userHooks = config.hooks && config.hooks.length > 0
      ? createUserHooksRunner({ hooks: config.hooks, cwd, baseEnv: shellBaseEnv(deps.env, hiddenEnv), onWarning })
      : undefined;

    const getCustomMode = () => {
      const cm = config.modes?.[currentMode];
      if (!cm) return undefined;
      return {
        ...(cm.groups ? { groups: cm.groups } : {}),
        ...(cm.editGlobs ? { editGlobs: cm.editGlobs } : {}),
      };
    };

    const sharedGateBase = {
      cwd, additionalCwds: opts.additionalCwds, rules: config.permissions.rules,
      allow: opts.allow, allowAll: opts.allowAll, rulesPath: permissionsPath(home, cwd), platform: deps.platform,
      tools: toolset.all, memoryTools: memorySession.tools, skillsEnabled: toolset.skills !== undefined,
      isPlanMode: () => planMode,
      getPermissionMode: () => currentPermissionMode, folderTrusted: trust.trusted, onWarning,
      instructionNames: config.instructions.files, homedir: deps.homedir,
      diffPreview: config.permissions.diffPreview ?? true,
      checkEstop: (call: ToolCallInfo) => estopReasonFor(home, call.name, call.describe?.action),
      ...(userHooks ? { preToolHook: userHooks.preTool } : {}),
    };
    const gate = buildSessionGate({
      ...sharedGateBase,
      mode: opts.mode, ask: opts.ask, gateObserver: opts.gateObserver, checkpoints, getCustomMode,
    });
    // Background children use an unattended gate so they never block waiting for interactive prompts.
    const unattendedGate = buildSessionGate({
      ...sharedGateBase,
      mode: "unattended",
      getCustomMode,
    });
    const gateForProfile = (
      restriction: { groups?: ToolGroup[]; editGlobs?: string[] },
      background: boolean,
    ) =>
      buildSessionGate({
        ...sharedGateBase,
        mode: background ? "unattended" : opts.mode,
        ...(background ? {} : { ask: opts.ask, gateObserver: opts.gateObserver, checkpoints }),
        getCustomMode: () => restriction,
      });
    const providersFor = createContextProviderSet({
      cwd, additionalCwds: opts.additionalCwds, shellPath: config.bash.shell, env: deps.env, now: deps.now,
      platform: deps.platform, projectTrusted: trust.trusted, instructions: config.instructions,
      userInstructionsFile: userInstructionsPath(home), homedir: deps.homedir,
      memoryProvider: memorySession.contextProvider,
    });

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
    const verifyHooks = buildVerifyHooks({
      config, cwd, deps, hiddenEnv, trust, clientDelegatedFs: opts.clientDelegatedFs === true, fileState, batches,
      parallel: () => parallelTools, onWarning,
    });
    const verifyHook = verifyHooks.afterToolCall;
    const gatedWithVerify: typeof gate = verifyHooks.beforeEdit
      ? async (call, signal) => {
          const decision = await gate(call, signal);
          if (decision.decision === "allow") {
            await verifyHooks.beforeEdit!(call, signal).catch(() => {});
          }
          return decision;
        }
      : gate;
    const pathRules = createPathRules({ root: trust.root, cwd, trusted: trust.trusted, onWarning });
    const nestedInstr = config.instructions.nested
      ? createNestedInstructionsHook({ root: trust.root, cwd, trusted: trust.trusted, files: config.instructions.files, maxChars: config.instructions.maxChars })
      : undefined;
    const streamRules = compileStreamRules(pathRules.streamRules());
    const spend = createSpendMeter({
      home, sessionId, now: deps.now, onWarning,
      surface: activeSurface,
      caps: { day: config.limits.maxCostUsdPerDay, month: config.limits.maxCostUsdPerMonth },
      priced: (m) => costOf(m, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, overrides) !== undefined,
    });
    let overCap: CapCheck | undefined;
    let ledger: ReturnType<typeof spend.follow> | undefined;
    const memoryToolNames = new Set(memorySession.tools.map((t) => t.name));
    runSubagentImpl = buildSubagentRunner({
      config, subagent: subagentCfg, home, sessionDir: dir, outputsDir, trusted: trust.trusted,
      sessionId, cwd, system, parent: () => agentRef.agent, defaultModel: model,
      mainLlm: llm, primaryLlm: primary, wrapFallbacks,
      clientForModel: (m) => buildClient(buildVariantLlmConfig(config.llm, { model: m }), apiKey),
      windowOf, childTools: () => toolset.childTools, memoryToolNames, ownFileTools, mode: () => currentMode,
      gate: () => gate, unattendedGate: () => unattendedGate, gateForProfile,
      overSpendCap: (childrenCost) => overCap?.((ledger?.pending() ?? 0) + childrenCost),
      verifyHook, pathRules, batches, compactWith, priceOverrides: overrides, now: deps.now, onPlan: opts.onPlan, onWarning,
    });
    const stopChecks: ((info: { nudges: number; toolCallsSinceNudge: number }) => Promise<string | undefined>)[] = [];
    if (config.stopGate?.todos) {
      stopChecks.push(async () => {
        const entries = todoEntriesFromMessages(agentRef.agent?.messages ?? []);
        const open = (entries ?? []).filter((e) => e.status === "pending" || e.status === "in_progress");
        if (open.length === 0) return undefined;
        return `[stop-gate: ${open.length} open todo item${open.length === 1 ? "" : "s"} remain; complete them or update todo status before finishing.]`;
      });
    }
    if (userHooks) stopChecks.push(userHooks.stop);
    const beforeStop = stopChecks.length > 0
      ? createStopGateChain({
          maxNudges: config.stopGate?.maxNudges ?? 2,
          checks: stopChecks,
          isSkipped: () => planMode,
        })
      : undefined;
    const reviewKitRef: { kit?: ReviewKit } = {};
    let flushIndex = 0;
    const beforeCompaction: Hooks["beforeCompaction"] | undefined =
      config.review.memoryFlush === true && config.review.enabled && memorySession.tools.length > 0
        ? async (dropped, signal) => {
            const kit = reviewKitRef.kit;
            const a = agentRef.agent;
            if (!kit || !a || dropped.length === 0 || signal.aborted) return;
            const { digestHistory, buildReviewPrompt } = await import("../../review");
            const { createReviewRun, lastReviewIndex, formatReviewNotice } = await import("./review");
            if (signal.aborted) return;
            const fence = randomUUID().replaceAll("-", "").slice(0, 16);
            const history = digestHistory(dropped, { fence });
            flushIndex = Math.max(await lastReviewIndex(dir), flushIndex) + 1;
            if (signal.aborted) return;
            const run = createReviewRun(
              kit,
              { kind: "flush", index: flushIndex, history },
              { autoAcceptSkills: config.review.autoAcceptSkills },
            );
            const onAbort = () => run.agent.abort();
            signal.addEventListener("abort", onAbort, { once: true });
            const toolCalls: string[] = [];
            const saved: string[] = [];
            const off = run.agent.subscribe((ev) => {
              if (ev.type === "tool_execution_start") {
                toolCalls.push(ev.toolName);
              } else if (ev.type === "tool_execution_end" && !ev.isError) {
                if (kit.memoryTools.some((t) => t.name === ev.toolName && !t.readOnly)) saved.push(ev.toolName);
              }
            });
            try {
              const res = await run.agent.prompt(buildReviewPrompt("flush", run.toolNames, { snapshotTaken: true, fence }));
              await a
                .logReview({
                  kind: "flush",
                  reason: res.stopReason,
                  toolCalls,
                  saved,
                  logPath: run.logPath,
                  ...(run.agent.cost !== undefined ? { costUsd: run.agent.cost } : {}),
                })
                .catch(() => {});
              if (saved.length > 0) {
                const note = formatReviewNotice(
                  { kind: "flush", reason: res.stopReason, saved, toolCalls, costUsd: run.agent.cost },
                  config.review.autoAcceptSkills,
                );
                if (note) onWarning(note);
              }
            } finally {
              off();
              signal.removeEventListener("abort", onAbort);
              await run.agent.close?.().catch(() => {});
            }
          }
        : undefined;
    let activeProviders = providersFor(toolset.skills);
    const agent = buildMainAgent({
      llm, model, system, compactWith, tools: toolset.offered, sessionId, cwd, config, contextWindow,
      mode: currentMode, explicitMode: opts.sessionMode !== undefined, gate: gatedWithVerify, checkpoints,
      afterToolCall: composeAfterToolCall(
        onWarning,
        verifyHook,
        pathRules.afterToolCall,
        nestedInstr?.afterToolCall as typeof pathRules.afterToolCall | undefined,
        userHooks?.postTool,
      ),
      memory: memorySession, providers: activeProviders, priceOverrides: overrides, now: deps.now, onWarning, resume,
      sink,
      ...(beforeCompaction ? { beforeCompaction } : {}),
      ...(beforeStop ? { beforeStop } : {}),
      ...(userHooks ? { onSessionStart: userHooks.sessionStart } : {}),
      ...(redactor ? { redactor } : {}),
      ...(streamRules.length > 0 ? { streamRules } : {}),
      ...(opts.maxWallS !== undefined ? { maxWallS: opts.maxWallS } : {}),
      spendCheck: async () => {
        overCap = await spend.load(agentRef.agent?.model ?? model);
        const check = overCap;
        return check && (() => check(ledger?.pending() ?? 0));
      },
    });
    agentRef.agent = agent;
    ledger = spend.follow(agent, "prompt");
    const cacheMiss = createCacheMissWatcher(onWarning);
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        batches.note(event.message.content);
        if (event.message.usage) cacheMiss.observe(agent.model, event.message.usage);
      }
      if (event.type === "compaction") {
        pathRules.reset();
        nestedInstr?.reset();
        cacheMiss.reset();
      }
      if (event.type === "agent_end") void checkpoints?.onTurnEnd();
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
    reviewKitRef.kit = reviewKit;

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
      ...(mcpSession.prompts ? { mcpPrompts: mcpSession.prompts } : {}),
      overSpendCap: async () => (await spend.load(agent.model))?.(ledger?.pending() ?? 0),
      recordSpend: (m, usage, cost) => spend.record({ model: m, usage, cost }, "prompt"),
      describe: (name, args) => describeToolCall(toolset.all, name, args),
      async stop() {
        if (stopped) return;
        stopped = true;
        if (pool) {
          pool.stopAll();
          let poolTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            pool.wait().catch(() => {}),
            new Promise<void>((r) => {
              poolTimer = setTimeout(r, 2_000);
              (poolTimer as { unref?: () => void }).unref?.();
            }),
          ]);
          clearTimeout(poolTimer);
        }
        bashGroups.killAll();
        await jobManager?.closeAll().catch(() => {});
        await stopMcp();
        try {
          await memorySession.stop();
        } catch (e) {
          onWarning(`memory stop failed: ${errorMessage(e)}`);
        }
        await agent.close();
        await checkpoints?.settle();
        await ledger?.flush();
        pruneSpillOutputs(outputsDir, (config.sessions?.maxSpillMb ?? 256) * 1024 * 1024);
      },
      listCheckpoints: async () => (checkpoints ? checkpoints.list() : []),
      undo: async (opts) => {
        if (!checkpoints) throw checkpointsOffError(checkpointsOff);
        return checkpoints.undo(opts);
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
