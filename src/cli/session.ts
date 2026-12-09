// Shared wiring for `chat` and `run`: config -> LLM -> session folder -> memory -> tools -> gate -> agent.

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  configPath,
  loadConfig,
  permissionsPath,
  resolveHome,
  sessionDir,
  sessionLogPath,
  sessionOutputsDir,
  type Config,
} from "../config";
import { Agent, createFileSink, type AskPermission, type ContextProvider, type Tool } from "../core";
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
import { createTools, resolveShell } from "../tools";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { buildLlmClient, priceOverrides } from "./llm";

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
  const cwd = deps.cwd;

  const apiKey = resolveApiKey(config, deps.env);
  const llm: LlmClient = (deps.createLlmClient ?? buildLlmClient)(config.llm, apiKey);
  const model = opts.model ?? config.llm.model;

  const sessionId = (deps.newSessionId ?? (() => randomUUID().slice(0, 8)))();
  const dir = sessionDir(home, cwd, sessionId, deps.now());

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
    const tools = [...base, ...memory.tools];

    const gate = createGate({
      cwd,
      mode: opts.mode,
      ...(opts.ask ? { ask: opts.ask } : {}),
      rules: config.permissions.rules,
      allow: opts.allow,
      allowAll: opts.allowAll,
      store: createFileRuleStore(permissionsPath(home, cwd), { onError: (e) => onWarning(e.message) }),
      irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
      defaultAllowTools: new Set(memory.tools.filter((t) => !t.irreversible).map((t) => t.name)),
      knownTools: new Set(tools.map((t) => t.name)),
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
    });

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

    const overrides = priceOverrides(config.pricing);
    const contextWindow = contextWindowOf(model, config.llm.contextWindow);
    if (contextWindow === undefined) {
      onWarning(
        `The context window of model "${model}" is unknown, so the context-limit guard is off. Set llm.context_window in the config.`,
      );
    }
    const session = memory;
    const priced = (usage: Parameters<typeof costOf>[1]) => costOf(model, usage, overrides);

    const agent = new Agent({
      llm,
      model,
      system: buildSystemPrompt({ memoryGuidance: memory.guidance }),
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
    });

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
