// Shared wiring for `chat` and `run`: config -> LLM -> session folder -> memory -> tools -> gate -> agent.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import {
  configPath,
  DEFAULT_MODE,
  DEFAULT_SUBAGENT,
  isFolderTrusted,
  loadConfig,
  MODES,
  permissionsPath,
  projectSkillsDir,
  resolveHome,
  sessionDir,
  sessionLogPath,
  sessionOutputsDir,
  skillsDir,
  skillsBackupsDir,
  type Config,
  type SessionModeName,
  type SubagentConfig,
} from "../config";
import {
  Agent,
  createFileSink,
  createMemorySink,
  type AskPermission,
  type ContextProvider,
  type GateDecision,
  type Hooks,
  type Tool,
  type ToolCallInfo,
} from "../core";
import {
  contextWindowOf,
  costOf,
  createFallbackLlmClient,
  registryContextWindow,
  registryPriceOverrides,
  type FallbackEntry,
  type LlmClient,
} from "../llm";
import {
  createMemoryProvider,
  defaultMemoryProviderName,
  startMemory,
  type MemoryProvider,
  type MemorySession,
} from "../memory";
import { createFileRuleStore, createGate } from "../permissions";
import {
  buildSystemPrompt,
  createEnvironmentProvider,
  createProjectInstructionsProvider,
  findGitRoot,
  findProjectInstructions,
} from "../prompt";
import { createSkills, SKILL_MANAGE_TOOL, SKILLS_LIST_TOOL, SKILL_VIEW_TOOL, type Skills } from "../skills";
import { createTodoTool, createTools, resolveShell } from "../tools";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { buildLlmClient, mergePriceOverrides, priceOverrides } from "./llm";
import { loadModelRegistry } from "./registry";
import { createVerifyHook } from "./verify";
import { createSubagentTool, SUBAGENT_TOOL, type RunSubagent } from "./subagent";
import {
  createCheckpointStore,
  listCheckpoints as listCheckpointRefs,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "./checkpoints";
import type { ReviewKit } from "./review";
import type { StoredSession } from "./session-store";

export interface LoadedConfig {
  config: Config;
  home: string;
  path: string;
}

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

/**
 * Environment variable names carrying configured API keys or tokens (primary LLM, fallbacks,
 * review model, and Telegram bot). Used to strip all configured secrets from shell/verify/MCP
 * child processes and to redact their values from error strings.
 */
export function secretEnvNames(config: Config): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined) => {
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(name);
  };
  add(config.llm.apiKeyEnv);
  for (const fb of config.llm.fallbacks ?? []) add(fb.apiKeyEnv);
  add(config.review.apiKeyEnv);
  add(config.telegram?.tokenEnv);
  return out;
}

/**
 * Derives an LLM config for a fallback, subagent, or review variant without leaking the primary
 * provider's `base_url` across providers or the primary model's `context_window` onto another model.
 */
export function buildVariantLlmConfig(
  primary: Config["llm"],
  over: {
    provider?: Config["llm"]["provider"];
    model?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    contextWindow?: number;
  },
): Config["llm"] {
  const provider = over.provider ?? primary.provider;
  const sameProvider = provider === primary.provider;
  const model = over.model ?? primary.model;
  const sameModel = sameProvider && model === primary.model;
  const baseUrl = over.baseUrl !== undefined ? over.baseUrl : sameProvider ? primary.baseUrl : undefined;
  const contextWindow =
    over.contextWindow !== undefined ? over.contextWindow : sameModel ? primary.contextWindow : undefined;
  const out: Config["llm"] = {
    ...primary,
    provider,
    model,
    ...(over.apiKeyEnv !== undefined ? { apiKeyEnv: over.apiKeyEnv } : {}),
  };
  if (baseUrl !== undefined) out.baseUrl = baseUrl;
  else delete out.baseUrl;
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  else delete out.contextWindow;
  return out;
}

/**
 * The environment the model's shell starts from: `env` without the variable(s) that hold API
 * keys/tokens or `KARSA_TRUST_PROJECT` (the KEY/SECRET/TOKEN name filter in the bash tool is only
 * a second net, and `bash.env_passthrough` cannot bring these back). Names compare without regard
 * to case, as on Windows.
 */
export function shellBaseEnv(
  env: CliDeps["env"],
  apiKeyEnv: string | Iterable<string>,
): Record<string, string | undefined> {
  const hidden = new Set<string>(["karsa_trust_project"]);
  if (typeof apiKeyEnv === "string") {
    if (apiKeyEnv !== "") hidden.add(apiKeyEnv.toLowerCase());
  } else {
    for (const name of apiKeyEnv) {
      if (name !== "") hidden.add(name.toLowerCase());
    }
  }
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (hidden.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

/** The API key from the environment. Never printed; errors name only the variable. */
export function resolveApiKey(config: Config, env: CliDeps["env"]): string {
  const name = config.llm.apiKeyEnv;
  if (name === "") return "";
  const value = env[name];
  if (value === undefined || value === "") {
    throw new CliError(
      `The environment variable ${name} is not set. Set it to your API key and try again (llm.api_key_env in the config names the variable).`,
    );
  }
  return value;
}

export interface SessionOptions {
  mode: "interactive" | "unattended";
  deps: CliDeps;
  loaded: LoadedConfig;
  /** Values of `--allow`. */
  allow: string[];
  allowAll: boolean;
  /** `--model`. */
  model?: string;
  /** Required for `interactive`. */
  ask?: AskPermission;
  onWarning: (message: string) => void;
  /** Continue this stored session (same folder, same id, same log) instead of starting a new one. */
  resume?: StoredSession;
  /** Working directory of the session. Default: `deps.cwd` (ACP sessions bring their own). */
  cwd?: string;
  /**
   * Tools added to the main agent only (for example from MCP servers the ACP client handed us).
   * They get no default permission: they ask like any unknown tool. A background review never gets them.
   */
  extraTools?: Tool[];
  /** Called after the permission gate decided a call, before the call runs. A throw is reported as a warning. */
  gateObserver?: (call: ToolCallInfo, decision: GateDecision) => void | Promise<void>;
  /**
   * Session mode for this session: `minimal` offers only read-only tools, `standard` is the
   * usual tool set run sequentially, `parallel` is standard plus concurrent tool execution.
   * Default: `[mode] default` from the config, else `standard`.
   */
  sessionMode?: SessionModeName;
  /** Extra folders a `read` may use without asking (ACP `additionalDirectories`). */
  additionalCwds?: string[];
  /** Replaces the static system prompt (ACP unstable `systemPrompt`); memory guidance is appended. */
  systemPrompt?: string;
  /** Live plan updates for the client (ACP `plan_update`), currently from the subagent runner. */
  onPlan?: (
    entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: "high" | "medium" | "low" }[],
    planId?: string,
  ) => void | Promise<void>;
  /** Tools replacing the built-in ones of the same name (ACP client-fs / client-terminal delegation). */
  toolOverrides?: Tool[];
  /** Take shadow-git workspace checkpoints at each prompt start (true for interactive `chat`). */
  checkpoints?: boolean;
  /** True when the ACP client overrides read/write tools (disables local `[verify]` shell checks). */
  clientDelegatedFs?: boolean;
}

/** Validates a `--mode` flag value; `undefined` stays undefined (config default applies). */
export function parseSessionMode(value: string | undefined): SessionModeName | undefined {
  if (value === undefined) return undefined;
  if (!(MODES as readonly string[]).includes(value)) {
    throw new CliError(`--mode must be one of: ${MODES.join(", ")} (got "${value}").`, 2);
  }
  return value as SessionModeName;
}

/** The tools a mode offers the model: minimal is read-only tools only. */
export function filterToolsForMode(tools: readonly Tool[], mode: SessionModeName): Tool[] {
  if (mode === "minimal") return tools.filter((t) => t.readOnly === true);
  return [...tools];
}

export interface Session {
  agent: Agent;
  sessionId: string;
  dir: string;
  model: string;
  /** The session mode currently in effect (see `setMode`). */
  readonly mode: SessionModeName;
  /** Switches the session mode live: filters the agent's tools and its parallel setting. */
  setMode(mode: SessionModeName): void;
  config: Config;
  contextWindow: number | undefined;
  /** Effective context window for `modelId` (explicit config for primary model -> models.dev -> built-in). */
  windowOf: (modelId: string) => number | undefined;
  memory: MemorySession;
  tools: Tool[];
  /** Skills, or `undefined` when `[skills] enabled = false`. */
  skills: Skills | undefined;
  /** What a background reviewer builds its agents from. */
  reviewKit: ReviewKit;
  /** Messages restored from a stored session (0 for a new one). */
  resumedMessages: number;
  /** Cost of one model call with the config's price overrides; `undefined` means unknown. */
  costOf: (usage: Parameters<typeof costOf>[1]) => number | undefined;
  /** One-line summary of a tool call, from the tool's own `describe`. */
  describe: (toolName: string, args: unknown) => string | undefined;
  /** Stops the memory session. Safe to call more than once; never throws. */
  stop: () => Promise<void>;
  /** Workspace checkpoints taken at each prompt start (shadow git), newest first. */
  listCheckpoints: () => Promise<{ ref: string; label: string }[]>;
  /** Restores the workspace to before the last prompt; throws with a clear message when impossible. */
  undo: () => Promise<{ ref: string; label: string; safetyRef?: string; removedUntracked: number }>;
}

export async function openSession(opts: SessionOptions): Promise<Session> {
  const { deps, loaded, onWarning } = opts;
  const { config, home } = loaded;
  const cwd = opts.cwd ?? deps.cwd;

  const hiddenEnv = secretEnvNames(config);
  const apiKey = resolveApiKey(config, deps.env);
  const buildClient = deps.createLlmClient ?? buildLlmClient;
  const primaryClient: LlmClient = buildClient(config.llm, apiKey);
  let llm: LlmClient = primaryClient;
  if (config.llm.fallbacks !== undefined && config.llm.fallbacks.length > 0) {
    const chain: FallbackEntry[] = [{ client: primaryClient }];
    for (const fb of config.llm.fallbacks) {
      const keyEnv = fb.apiKeyEnv ?? config.llm.apiKeyEnv;
      const key = keyEnv === "" ? "" : (deps.env[keyEnv] ?? "");
      if (keyEnv !== "" && key === "") {
        onWarning(`fallback ${fb.provider}/${fb.model} skipped: environment variable ${keyEnv} is not set`);
        continue;
      }
      chain.push({
        client: buildClient(
          buildVariantLlmConfig(config.llm, {
            provider: fb.provider,
            model: fb.model,
            apiKeyEnv: keyEnv,
            ...(fb.baseUrl !== undefined ? { baseUrl: fb.baseUrl } : {}),
          }),
          key,
        ),
        model: fb.model,
      });
    }
    if (chain.length > 1) llm = createFallbackLlmClient(chain);
  }
  const model = opts.model ?? config.llm.model;
  const subagentCfg: SubagentConfig = config.subagent ?? { ...DEFAULT_SUBAGENT };
  let currentMode: SessionModeName = opts.sessionMode ?? config.mode?.default ?? DEFAULT_MODE.default;

  const resume = opts.resume;
  const sessionId = resume ? resume.replay.header.id : (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = resume ? resume.dir : sessionDir(home, cwd, sessionId, deps.now());

  let memory: MemorySession | undefined;
  try {
    const provider = makeMemoryProvider(deps, config);
    memory = await startMemory(provider, { cwd, sessionId, onWarning }, onWarning);

    const createdBase = createTools({
      cwd,
      outputsDir: sessionOutputsDir(dir),
      bash: {
        ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
        timeoutS: config.bash.timeoutS,
        maxTimeoutS: config.bash.maxTimeoutS,
        envPassthrough: config.bash.envPassthrough,
      },
      baseEnv: shellBaseEnv(deps.env, hiddenEnv),
      ...(resume ? { resumeMessages: resume.replay.messages } : {}),
    });
    const overridesByName = new Map((opts.toolOverrides ?? []).map((t) => [t.name, t]));
    const base = createdBase.map((t) => overridesByName.get(t.name) ?? t);
    // The subagent tool exists before the gate (so it is a known tool) but its runner is
    // wired after the gate and the system prompt exist; both live in holders filled below.
    const childToolsRef: { tools: Tool[] } = { tools: [] };
    let gateRef: Hooks["beforeToolCall"] | undefined;
    let runSubagentImpl: RunSubagent | undefined;
    const subagentTool = subagentCfg.enabled
      ? createSubagentTool((prompt, signal) =>
          runSubagentImpl
            ? runSubagentImpl(prompt, signal)
            : Promise.reject(new Error("the subagent runner is not wired yet")),
        )
      : undefined;
    const skillWarned = new Set<string>();
    // Folder trust: a project's own AGENTS.md and .agents/skills are instructions, so they are
    // loaded only from trusted folders (or with KARSA_TRUST_PROJECT=1 for this run). The user's
    // own skills and their global instructions are never gated.
    const trustRoot = findGitRoot(cwd) ?? cwd;
    const quotedTrustRoot = /\s/.test(trustRoot) ? `"${trustRoot}"` : trustRoot;
    const projectTrusted =
      deps.env.KARSA_TRUST_PROJECT === "1" || isFolderTrusted(home, trustRoot, deps.platform);
    if (!projectTrusted) {
      let hasProjectSkills = false;
      try {
        hasProjectSkills = statSync(projectSkillsDir(cwd)).isDirectory();
      } catch {
        hasProjectSkills = false;
      }
      if (findProjectInstructions(cwd) !== undefined || hasProjectSkills) {
        onWarning(
          `Project instructions/skills in ${trustRoot} are not loaded because this folder is not trusted. ` +
            `Run \`karsa trust ${quotedTrustRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
        );
      }
    }
    // Skills are (re)built per MODE: their `tools:` conditions must be judged against the tools
    // the mode actually offers (a `tools: [bash]` skill must not appear in a minimal session).
    const makeSkills = (forMode: SessionModeName) => {
      if (!config.skills.enabled) return undefined;
      const offered = filterToolsForMode(
        [...base, ...memory!.tools, ...(opts.extraTools ?? []), ...(subagentTool ? [subagentTool] : [])],
        forMode,
      );
      return createSkills({
        ...(projectTrusted ? { projectRoot: projectSkillsDir(cwd) } : {}),
        userRoot: skillsDir(home),
        ...(deps.platform ? { platform: deps.platform } : {}),
        availableTools: new Set([
          ...offered.map((t) => t.name),
          SKILL_VIEW_TOOL,
          SKILLS_LIST_TOOL,
          ...(forMode === "minimal" ? [] : [SKILL_MANAGE_TOOL]),
        ]),
        // Every skill call looks at the folders again; say each problem once.
        onWarning: (m) => {
          if (skillWarned.has(m)) return;
          skillWarned.add(m);
          onWarning(m);
        },
      });
    };
    let skills = makeSkills(currentMode);
    let sessionTools = [
      ...base,
      ...memory.tools,
      ...(skills?.tools ?? []),
      ...(opts.extraTools ?? []),
      ...(subagentTool ? [subagentTool] : []),
    ];
    const tools = sessionTools;
    childToolsRef.tools = sessionTools.filter((t) => t.name !== SUBAGENT_TOOL);

    const baseGate = createGate({
      cwd,
      ...(opts.additionalCwds !== undefined ? { additionalCwds: opts.additionalCwds } : {}),
      mode: opts.mode,
      ...(opts.ask ? { ask: opts.ask } : {}),
      rules: config.permissions.rules,
      allow: opts.allow,
      allowAll: opts.allowAll,
      store: createFileRuleStore(permissionsPath(home, cwd), { onError: (e) => onWarning(e.message) }),
      irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
      defaultAllowTools: new Set([
        ...memory.tools.filter((t) => !t.irreversible).map((t) => t.name),
        ...(skills ? [SKILL_VIEW_TOOL, SKILLS_LIST_TOOL] : []),
        // In-memory planning state only; it touches no file.
        "todo",
      ]),
      knownTools: new Set(tools.map((t) => t.name)),
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
    });

    const observer = opts.gateObserver;
    const gate: Hooks["beforeToolCall"] = observer
      ? async (call, signal) => {
          const decision = await baseGate(call, signal);
          try {
            await observer(call, decision);
          } catch (e) {
            onWarning(`permission observer failed: ${errorMessage(e)}`);
          }
          return decision;
        }
      : baseGate;
    gateRef = gate;

    let shell: string | undefined;
    try {
      shell = resolveShell({ ...(config.bash.shell ? { shellPath: config.bash.shell } : {}), env: deps.env });
    } catch {
      shell = undefined; // the bash tool reports this itself when it is used
    }
    const contextProviders: ContextProvider[] = [
      createEnvironmentProvider({
        cwd,
        ...(opts.additionalCwds !== undefined ? { additionalDirs: opts.additionalCwds } : {}),
        ...(shell !== undefined ? { shell } : {}),
        now: () => new Date(deps.now()),
        ...(deps.platform ? { platform: deps.platform } : {}),
      }),
      createProjectInstructionsProvider({ cwd, trusted: projectTrusted }),
    ];
    if (memory.contextProvider) contextProviders.push(memory.contextProvider);
    if (skills) contextProviders.push(skills.contextProvider);
    let activeProviders = [...contextProviders];

    const agentRef: { agent?: Agent } = {};

    // models.dev registry sits between the built-in tables and explicit config: config
    // `[pricing]`/`context_window` still win field-by-field. Cache-only unless wired fetcher.
    const registry = await loadModelRegistry(home, deps.fetchModelsDev, deps.now);
    const windowOf = (m: string): number | undefined => {
      const configured = m === config.llm.model ? config.llm.contextWindow : undefined;
      return (
        (configured !== undefined && Number.isFinite(configured) && configured > 0 ? configured : undefined) ??
        registryContextWindow(registry, m) ??
        contextWindowOf(m)
      );
    };
    const overrides = mergePriceOverrides(registryPriceOverrides(registry), priceOverrides(config.pricing));
    const contextWindow = windowOf(model);
    if (contextWindow === undefined) {
      onWarning(
        `The context window of model "${model}" is unknown, so the context-limit guard is off. Set llm.context_window in the config.`,
      );
    }
    const session = memory;
    const priced = (usage: Parameters<typeof costOf>[1]) =>
      costOf(agentRef.agent?.model ?? model, usage, overrides);

    const system =
      opts.systemPrompt !== undefined && opts.systemPrompt.trim() !== ""
        ? memory.guidance.trim() !== ""
          ? `${opts.systemPrompt}\n\n${memory.guidance}`
          : opts.systemPrompt
        : buildSystemPrompt({ memoryGuidance: memory.guidance, skills: skills !== undefined });

    // Structured compaction summarizer on the main model (opt out with [compaction] llm = false).
    // Any failure returns undefined and core falls back to the deterministic summary.
    const compactWith =
      config.compaction?.llmSummary === false
        ? undefined
        : async (prompt: string, signal: AbortSignal) => {
            const ac = new AbortController();
            const onAbort = () => ac.abort();
            if (signal.aborted) ac.abort();
            else signal.addEventListener("abort", onAbort, { once: true });
            const timer = setTimeout(() => ac.abort(), 120_000);
            try {
              let text = "";
              let usage: Parameters<typeof costOf>[1] | undefined;
              for await (const ev of llm.stream(
                {
                  model: agentRef.agent?.model ?? model,
                  system: "You summarize conversations for context compaction. Output only the structured summary.",
                  messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
                  tools: [],
                },
                ac.signal,
              )) {
                if (ev.type === "text_delta") text += ev.text;
                else if (ev.type === "done") {
                  usage = ev.usage;
                  if (text === "") {
                    text = ev.message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
                  }
                } else if (ev.type === "error") {
                  return undefined;
                }
              }
              const summary = text.trim();
              return summary === "" ? undefined : { summary, ...(usage !== undefined ? { usage } : {}) };
            } catch {
              return undefined;
            } finally {
              clearTimeout(timer);
              signal.removeEventListener("abort", onAbort);
            }
          };

    let verifyHook: Hooks["afterToolCall"] | undefined;
    if (config.verify?.command !== undefined) {
      if (!projectTrusted) {
        onWarning(
          `Verification command in ${trustRoot} is disabled because this folder is not trusted. ` +
            `Run \`karsa trust ${quotedTrustRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
        );
      } else if (opts.clientDelegatedFs) {
        onWarning(
          `Verification command "${config.verify.command}" is skipped because file operations are delegated to the ACP client.`,
        );
      } else {
        verifyHook = createVerifyHook({
          command: config.verify.command,
          cwd,
          ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
          baseEnv: shellBaseEnv(deps.env, hiddenEnv),
          envPassthrough: config.bash.envPassthrough,
          ...(config.verify.timeoutS !== undefined ? { timeoutS: config.verify.timeoutS } : {}),
          ...(deps.platform ? { platform: deps.platform } : {}),
          onWarning,
        });
      }
    }

    runSubagentImpl = async (promptText, signal) => {
      // The parent's CURRENT model (it may have been switched live via ACP set_model), unless
      // the config pins a subagent model of its own.
      const childModel = subagentCfg.model ?? agentRef.agent?.model ?? model;
      const childLlm =
        subagentCfg.model !== undefined
          ? (deps.createLlmClient ?? buildLlmClient)(buildVariantLlmConfig(config.llm, { model: childModel }), apiKey)
          : llm;
      const childWindow = windowOf(childModel);
      // The child shares the session's remaining cost budget instead of spending a fresh one
      // per delegation (its spend is also absorbed into the parent's totals when it returns).
      const maxCost = config.limits.maxCostUsd;
      const parentCost = agentRef.agent?.cost;
      const childMaxCost =
        maxCost === undefined ? undefined : parentCost === undefined ? maxCost : Math.max(0, maxCost - parentCost);
      let calls = 0;
      const childTools = filterToolsForMode(
        childToolsRef.tools.map((t) => (t.name === "todo" ? createTodoTool() : t)),
        currentMode,
      );
      const child = new Agent({
        llm: childLlm,
        model: childModel,
        system,
        ...(compactWith ? { compactWith } : {}),
        tools: childTools,
        sessionId: `${sessionId}-sub`,
        cwd,
        limits: {
          maxTurns: subagentCfg.maxTurns,
          ...(childMaxCost !== undefined ? { maxCostUsd: childMaxCost } : {}),
          ...(childWindow !== undefined ? { contextWindow: childWindow } : {}),
          ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
        },
        hooks: {
          beforeToolCall:
            gateRef ??
            (async () => ({ decision: "deny" as const, source: "unattended" as const, reason: "no permission gate" })),
          ...(verifyHook ? { afterToolCall: verifyHook } : {}),
        },
        sink: createMemorySink(),
        costOf: (m, usage) => costOf(m, usage, overrides),
        now: deps.now,
        onInternalError: (e) => onWarning(`subagent internal error: ${errorMessage(e)}`),
      });
      child.subscribe((event) => {
        if (event.type === "turn_start") calls++;
      });
      const onAbort = () => child.abort();
      if (signal) {
        if (signal.aborted) child.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      const emitPlan = async (status: "in_progress" | "completed" | "failed"): Promise<void> => {
        if (opts.onPlan === undefined) return;
        const flat = promptText.replace(/\s+/g, " ").trim();
        const label = `${status === "failed" ? "[failed] " : ""}Subagent: ${
          flat.length > 80 ? `${flat.slice(0, 77)}...` : flat
        }`;
        const mappedStatus = status === "failed" ? ("completed" as const) : status;
        try {
          await opts.onPlan([{ content: label, status: mappedStatus, priority: "medium" }], "karsa-plan");
        } catch (e) {
          onWarning(`plan update failed: ${errorMessage(e)}`);
        }
      };
      try {
        await emitPlan("in_progress");
        const result = await child.prompt(promptText);
        agentRef.agent?.absorbUsage(child.usage, child.cost);
        await emitPlan(result.stopReason === "end_turn" ? "completed" : "failed");
        const last = [...child.messages].reverse().find((m) => m.role === "assistant");
        const text = last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
        return { text, modelCalls: calls, costUsd: child.cost, stopReason: result.stopReason };
      } catch (e) {
        agentRef.agent?.absorbUsage(child.usage, child.cost);
        await emitPlan("failed");
        throw e;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };

    // Shadow-git checkpoints at every prompt start when enabled (`chat`). `KARSA_NO_CHECKPOINTS=1`
    // opts out. The first failure (usually: git missing) warns once; the session runs on regardless.
    const checkpointStore =
      opts.checkpoints === true && deps.env.KARSA_NO_CHECKPOINTS !== "1"
        ? createCheckpointStore(home, sessionId, cwd)
        : undefined;
    let promptCount = 0;
    let checkpointWarned = false;
    const onPromptStart = checkpointStore
      ? async (): Promise<void> => {
          promptCount++;
          try {
            await takeCheckpoint(checkpointStore, `prompt ${promptCount}`);
          } catch (e) {
            if (!checkpointWarned) {
              checkpointWarned = true;
              onWarning(`workspace checkpoints are unavailable: ${errorMessage(e)}`);
            }
          }
        }
      : undefined;

    const agent = new Agent({
      llm,
      model,
      system,
      ...(compactWith ? { compactWith } : {}),
      tools: filterToolsForMode(tools, currentMode),
      sessionId,
      cwd,
      ...(config.llm.maxTokens !== undefined ? { maxTokens: config.llm.maxTokens } : {}),
      limits: {
        maxTurns: config.limits.maxTurns,
        ...(config.limits.maxCostUsd !== undefined ? { maxCostUsd: config.limits.maxCostUsd } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
        // An explicitly chosen mode wins over the config: --mode standard means sequential
        // even when [limits] parallel_tools is on. Only the config default defers to it.
        parallelTools:
          currentMode === "parallel" ? true : opts.sessionMode !== undefined ? false : (config.limits.parallelTools ?? false),
      },
      hooks: {
        beforeToolCall: gate,
        ...(onPromptStart ? { onPromptStart } : {}),
        ...(verifyHook ? { afterToolCall: verifyHook } : {}),
        onTurnEnd: (snapshot) => session.onTurnEnd(snapshot),
      },
      contextProviders,
      sink: createFileSink(sessionLogPath(dir)),
      costOf: (m, usage) => costOf(m, usage, overrides),
      now: deps.now,
      onInternalError: (e) => onWarning(`internal error: ${errorMessage(e)}`),
      ...(resume
        ? {
            resume: {
              messages: resume.replay.messages,
              lastSeq: resume.replay.lastSeq,
              headerWritten: true,
              usage: {
                usage: resume.replay.usage,
                cost: resume.replay.cost,
                ...(resume.replay.lastCall ? { lastCall: resume.replay.lastCall } : {}),
                calls: resume.replay.calls,
              },
            },
          }
        : {}),
    });

    agentRef.agent = agent;

    const readTool = base.find((t) => t.name === "read");
    if (!readTool) throw new Error("internal: the read tool is missing");
    // Review agents may run on their own model/provider ([review] model/provider/...); without
    // any override they share the main client, its model and its prompt cache.
    const reviewCfg = config.review;
    const hasReviewOverride =
      reviewCfg.model !== undefined ||
      reviewCfg.provider !== undefined ||
      reviewCfg.baseUrl !== undefined ||
      reviewCfg.apiKeyEnv !== undefined ||
      reviewCfg.contextWindow !== undefined;
    let reviewLlm = llm;
    let reviewModel = model;
    let reviewContextWindow = contextWindow;
    if (hasReviewOverride) {
      let reviewKey = apiKey;
      let reviewFellBack = false;
      let endpointDiffers =
        (reviewCfg.provider !== undefined && reviewCfg.provider !== config.llm.provider) ||
        (reviewCfg.baseUrl !== undefined && reviewCfg.baseUrl !== config.llm.baseUrl);
      if (reviewCfg.apiKeyEnv !== undefined && reviewCfg.apiKeyEnv !== config.llm.apiKeyEnv) {
        const v = reviewCfg.apiKeyEnv === "" ? "" : deps.env[reviewCfg.apiKeyEnv];
        if (v !== undefined && v !== "") {
          reviewKey = v;
          endpointDiffers = false;
        } else if (reviewCfg.apiKeyEnv !== "" && endpointDiffers) {
          // Never present the MAIN provider's key to a DIFFERENT endpoint. Reviews fall back
          // to the main client/model wholesale instead (chat itself is unaffected).
          onWarning(
            `The environment variable ${reviewCfg.apiKeyEnv} (review.api_key_env) is not set; reviews use the main model instead of a separate one.`,
          );
          reviewFellBack = true;
        } else if (reviewCfg.apiKeyEnv !== "") {
          onWarning(
            `The environment variable ${reviewCfg.apiKeyEnv} (review.api_key_env) is not set; reviews use the main provider's key.`,
          );
        }
      }
      if (!reviewFellBack) {
        const reviewLlmConfig = buildVariantLlmConfig(config.llm, {
          ...(reviewCfg.provider !== undefined ? { provider: reviewCfg.provider } : {}),
          ...(reviewCfg.model !== undefined ? { model: reviewCfg.model } : {}),
          ...(reviewCfg.baseUrl !== undefined ? { baseUrl: reviewCfg.baseUrl } : {}),
          ...(reviewCfg.apiKeyEnv !== undefined ? { apiKeyEnv: reviewCfg.apiKeyEnv } : {}),
          ...(reviewCfg.contextWindow !== undefined ? { contextWindow: reviewCfg.contextWindow } : {}),
        });
        reviewLlm = (deps.createLlmClient ?? buildLlmClient)(reviewLlmConfig, reviewKey);
        reviewModel = reviewCfg.model ?? model;
        reviewContextWindow =
          reviewCfg.contextWindow ?? (reviewCfg.model !== undefined ? windowOf(reviewModel) : contextWindow);
      }
    }
    const reviewKit: ReviewKit = {
      llm: reviewLlm,
      model: reviewModel,
      system,
      cwd,
      dir,
      sessionId,
      skillsDir: skillsDir(home),
      skillsBackupsDir: skillsBackupsDir(home),
      readTool,
      skillTools: skills?.tools ?? [],
      memoryTools: memory.tools,
      rules: config.permissions.rules,
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
      maxIterations: config.review.maxIterations,
      ...(reviewContextWindow !== undefined ? { contextWindow: reviewContextWindow } : {}),
      costOf: (m, usage) => costOf(m, usage, overrides),
      now: deps.now,
      onWarning,
    };

    let stopped = false;
    return {
      agent,
      sessionId,
      dir,
      get model() {
        return agent.model; // live: ACP set_model switches the agent's model
      },
      get mode() {
        return currentMode;
      },
      setMode(next: SessionModeName) {
        currentMode = next;
        // A live switch is explicit: standard is sequential even if the config enabled parallel.
        agent.setParallelTools(next === "parallel");
        if (skills) {
          // Rebuild the skills against the new mode's tool set so `tools:` conditions follow the
          // switch (the already-sent <skills> index block itself cannot be unsent).
          const fresh = makeSkills(next);
          if (fresh) {
            const freshByName = new Map(fresh.tools.map((t) => [t.name, t]));
            sessionTools = sessionTools.map((t) => freshByName.get(t.name) ?? t);
            childToolsRef.tools = sessionTools.filter((t) => t.name !== SUBAGENT_TOOL);
            agent.setTools(filterToolsForMode(sessionTools, next));
            activeProviders = activeProviders.map((p) => (p === skills!.contextProvider ? fresh.contextProvider : p));
            agent.setContextProviders(activeProviders);
            reviewKit.skillTools = fresh.tools;
            skills = fresh;
            return;
          }
        }
        agent.setTools(filterToolsForMode(sessionTools, next));
      },
      config,
      contextWindow,
      windowOf,
      memory,
      get tools() {
        return sessionTools;
      },
      get skills() {
        return skills;
      },
      reviewKit,
      resumedMessages: resume ? resume.replay.messages.length : 0,
      costOf: priced,
      describe(name, args) {
        const tool = tools.find((t) => t.name === name);
        if (!tool?.describe) return undefined;
        try {
          return tool.describe(args).summary;
        } catch {
          return undefined;
        }
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        try {
          await session.stop();
        } catch (e) {
          onWarning(`memory stop failed: ${errorMessage(e)}`);
        }
      },
      async listCheckpoints() {
        if (!checkpointStore) return [];
        return listCheckpointRefs(checkpointStore);
      },
      async undo() {
        if (!checkpointStore) {
          throw new Error(
            deps.env.KARSA_NO_CHECKPOINTS === "1"
              ? "workspace checkpoints are disabled (KARSA_NO_CHECKPOINTS=1)"
              : "workspace checkpoints are not enabled for this session",
          );
        }
        const target = await undoTarget(checkpointStore);
        if (!target) throw new Error("no checkpoints yet for this session");
        const r = await restoreCheckpoint(checkpointStore, target);
        return {
          ref: target.ref,
          label: target.label,
          ...(r.safetyRef !== undefined ? { safetyRef: r.safetyRef } : {}),
          removedUntracked: r.removedUntracked,
        };
      },
    };
  } catch (e) {
    // Do not leave a started memory session (and its child process) behind.
    if (memory) await memory.stop().catch(() => {});
    throw e;
  }
}
