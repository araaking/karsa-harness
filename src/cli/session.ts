// Shared wiring for `chat` and `run`: config -> LLM -> session folder -> memory -> tools -> gate -> agent.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  configPath,
  loadConfig,
  permissionsPath,
  projectSkillsDir,
  resolveHome,
  sessionDir,
  sessionLogPath,
  sessionOutputsDir,
  skillsDir,
  type Config,
} from "../config";
import {
  Agent,
  createFileSink,
  type AskPermission,
  type ContextProvider,
  type GateDecision,
  type Hooks,
  type Tool,
  type ToolCallInfo,
} from "../core";
import { contextWindowOf, costOf, type LlmClient } from "../llm";
import {
  createMemoryProvider,
  defaultMemoryProviderName,
  startMemory,
  type MemoryProvider,
  type MemorySession,
} from "../memory";
import { createFileRuleStore, createGate } from "../permissions";
import { buildSystemPrompt, createEnvironmentProvider, createProjectInstructionsProvider } from "../prompt";
import { createSkills, SKILL_VIEW_TOOL, type Skills } from "../skills";
import { createTools, resolveShell } from "../tools";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { buildLlmClient, priceOverrides } from "./llm";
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
 * The environment the model's shell starts from: `env` without the variable that holds the API
 * key, whatever it is called (the KEY/SECRET/TOKEN name filter in the bash tool is only a second
 * net, and `bash.env_passthrough` cannot bring this one back). Names compare without regard to
 * case, as on Windows.
 */
export function shellBaseEnv(env: CliDeps["env"], apiKeyEnv: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const hidden = apiKeyEnv.toLowerCase();
  for (const [name, value] of Object.entries(env)) {
    if (hidden !== "" && name.toLowerCase() === hidden) continue;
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
}

export interface Session {
  agent: Agent;
  sessionId: string;
  dir: string;
  model: string;
  config: Config;
  contextWindow: number | undefined;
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
}

export async function openSession(opts: SessionOptions): Promise<Session> {
  const { deps, loaded, onWarning } = opts;
  const { config, home } = loaded;
  const cwd = opts.cwd ?? deps.cwd;

  const apiKey = resolveApiKey(config, deps.env);
  const llm: LlmClient = (deps.createLlmClient ?? buildLlmClient)(config.llm, apiKey);
  const model = opts.model ?? config.llm.model;

  const resume = opts.resume;
  const sessionId = resume ? resume.replay.header.id : (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = resume ? resume.dir : sessionDir(home, cwd, sessionId, deps.now());

  let memory: MemorySession | undefined;
  try {
    const provider = makeMemoryProvider(deps, config);
    memory = await startMemory(provider, { cwd, sessionId, onWarning }, onWarning);

    const base = createTools({
      cwd,
      outputsDir: sessionOutputsDir(dir),
      bash: {
        ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
        timeoutS: config.bash.timeoutS,
        maxTimeoutS: config.bash.maxTimeoutS,
        envPassthrough: config.bash.envPassthrough,
      },
      baseEnv: shellBaseEnv(deps.env, config.llm.apiKeyEnv),
    });
    const skillWarned = new Set<string>();
    const skills = config.skills.enabled
      ? createSkills({
          projectRoot: projectSkillsDir(cwd),
          userRoot: skillsDir(home),
          // Every skill call looks at the folders again; say each problem once.
          onWarning: (m) => {
            if (skillWarned.has(m)) return;
            skillWarned.add(m);
            onWarning(m);
          },
        })
      : undefined;
    const tools = [...base, ...memory.tools, ...(skills?.tools ?? []), ...(opts.extraTools ?? [])];

    const baseGate = createGate({
      cwd,
      mode: opts.mode,
      ...(opts.ask ? { ask: opts.ask } : {}),
      rules: config.permissions.rules,
      allow: opts.allow,
      allowAll: opts.allowAll,
      store: createFileRuleStore(permissionsPath(home, cwd), { onError: (e) => onWarning(e.message) }),
      irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
      defaultAllowTools: new Set([
        ...memory.tools.filter((t) => !t.irreversible).map((t) => t.name),
        ...(skills ? [SKILL_VIEW_TOOL] : []),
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

    let shell: string | undefined;
    try {
      shell = resolveShell({ ...(config.bash.shell ? { shellPath: config.bash.shell } : {}), env: deps.env });
    } catch {
      shell = undefined; // the bash tool reports this itself when it is used
    }
    const contextProviders: ContextProvider[] = [
      createEnvironmentProvider({
        cwd,
        ...(shell !== undefined ? { shell } : {}),
        now: () => new Date(deps.now()),
        ...(deps.platform ? { platform: deps.platform } : {}),
      }),
      createProjectInstructionsProvider({ cwd }),
    ];
    if (memory.contextProvider) contextProviders.push(memory.contextProvider);
    if (skills) contextProviders.push(skills.contextProvider);

    const overrides = priceOverrides(config.pricing);
    const contextWindow = contextWindowOf(model, config.llm.contextWindow);
    if (contextWindow === undefined) {
      onWarning(
        `The context window of model "${model}" is unknown, so the context-limit guard is off. Set llm.context_window in the config.`,
      );
    }
    const session = memory;
    const priced = (usage: Parameters<typeof costOf>[1]) => costOf(model, usage, overrides);

    const system = buildSystemPrompt({ memoryGuidance: memory.guidance, skills: skills !== undefined });
    const agent = new Agent({
      llm,
      model,
      system,
      tools,
      sessionId,
      cwd,
      ...(config.llm.maxTokens !== undefined ? { maxTokens: config.llm.maxTokens } : {}),
      limits: {
        maxTurns: config.limits.maxTurns,
        ...(config.limits.maxCostUsd !== undefined ? { maxCostUsd: config.limits.maxCostUsd } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      },
      hooks: {
        beforeToolCall: gate,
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

    const readTool = base.find((t) => t.name === "read");
    if (!readTool) throw new Error("internal: the read tool is missing");
    const reviewKit: ReviewKit = {
      llm,
      model,
      system,
      cwd,
      dir,
      sessionId,
      readTool,
      skillTools: skills?.tools ?? [],
      memoryTools: memory.tools,
      rules: config.permissions.rules,
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
      maxIterations: config.review.maxIterations,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      costOf: (m, usage) => costOf(m, usage, overrides),
      now: deps.now,
      onWarning,
    };

    let stopped = false;
    return {
      agent,
      sessionId,
      dir,
      model,
      config,
      contextWindow,
      memory,
      tools,
      skills,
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
    };
  } catch (e) {
    // Do not leave a started memory session (and its child process) behind.
    if (memory) await memory.stop().catch(() => {});
    throw e;
  }
}
