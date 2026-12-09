// `karsa setup`: memory provider, LLM settings, then `config.toml`.

import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import {
  ConfigError,
  DEFAULT_MAX_TIMEOUT_S,
  DEFAULT_MAX_TURNS,
  DEFAULT_REVIEW,
  DEFAULT_SKILLS,
  DEFAULT_TIMEOUT_S,
  LLM_PROVIDERS,
  configPath,
  isEnvVarName,
  loadConfig,
  parseConfig,
  resolveHome,
  stringifyConfig,
  writeConfig,
  type Config,
  type LlmConfig,
  type LlmProviderName,
} from "../config";
import { createMemoryProvider, defaultMemoryProviderName, memoryProviderNames, type MemoryProvider } from "../memory";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createPrompter } from "./io";

export const SETUP_HELP = `Usage: karsa setup [options]

Chooses the memory provider, asks which model to use, and writes config.toml.
Anything you pass as a flag is not asked. Use --yes to accept defaults and never ask.

Options:
      --memory <name>     Memory provider (default: ${defaultMemoryProviderName}; choices: ${memoryProviderNames.join(", ")}).
                          "none" turns memory off and skips its setup.
      --yes               Do not ask questions; fail if a required value is missing
      --business <name>   Memory: business name, for providers that use one
      --agent <name>      Memory: agent name, for providers that use one
      --semantic          Memory: enable semantic search (may download a model)
      --provider <name>   LLM provider: ${LLM_PROVIDERS.join(" or ")}
      --model <id>        Model id
      --base-url <url>    API base URL (required for openai-compat)
      --key-env <NAME>    NAME of the environment variable that holds the API key
                          (never the key itself). Empty is allowed for a local server.
  -h, --help              Show this help

The API key is never stored. Set it in your environment before you run karsa chat.
`;

const SETUP_OPTIONS = {
  memory: { type: "string" },
  yes: { type: "boolean" },
  business: { type: "string" },
  agent: { type: "string" },
  semantic: { type: "boolean" },
  provider: { type: "string" },
  model: { type: "string" },
  "base-url": { type: "string" },
  "key-env": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const KEY_ENV_ERROR =
  "The API key variable must be the NAME of an environment variable (letters, digits and underscores), not the key itself.";

interface LlmAnswers {
  provider: LlmProviderName;
  model: string;
  baseUrl?: string;
  apiKeyEnv: string;
}

interface Flags {
  provider?: string;
  model?: string;
  baseUrl?: string;
  keyEnv?: string;
}

function isProvider(v: string): v is LlmProviderName {
  return (LLM_PROVIDERS as readonly string[]).includes(v);
}

/** What `--yes` cannot fill in, as flag names. Empty means the flags and any existing config are enough. */
function missingForYes(flags: Flags, existing: Config | undefined): string[] {
  const missing: string[] = [];
  const provider = flags.provider ?? existing?.llm.provider;
  if (provider === undefined) missing.push("--provider <openai-compat|anthropic>");
  if (flags.model === undefined && !(provider !== undefined && existing?.llm.provider === provider)) missing.push("--model <id>");
  if (provider === "openai-compat") {
    const sameProvider = existing?.llm.provider === "openai-compat";
    if (flags.baseUrl === undefined && !(sameProvider && existing?.llm.baseUrl)) missing.push("--base-url <url>");
    if (flags.keyEnv === undefined && !sameProvider) missing.push('--key-env <NAME> (use "" for a local server without a key)');
  }
  return missing;
}

export async function setupCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: SETUP_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(SETUP_HELP);
    return 0;
  }
  const yes = values.yes === true;
  const out = (s: string) => void deps.stdout.write(`${s}\n`);
  const warn = (s: string) => void deps.stderr.write(`warning: ${s}\n`);

  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const path = configPath(home);

  let existing: Config | undefined;
  let fileExists = false;
  try {
    await access(path);
    fileExists = true;
    existing = await loadConfig(path, { defaultMemoryProvider: defaultMemoryProviderName });
  } catch (e) {
    if (fileExists) warn(`The existing config is not valid and its values are ignored: ${errorMessage(e)}`);
  }

  const flags: Flags = {
    ...(values.provider !== undefined ? { provider: values.provider } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values["base-url"] !== undefined ? { baseUrl: values["base-url"] } : {}),
    ...(values["key-env"] !== undefined ? { keyEnv: values["key-env"] } : {}),
  };
  if (flags.provider !== undefined && !isProvider(flags.provider)) {
    throw new CliError(`--provider must be one of: ${LLM_PROVIDERS.join(", ")}.`, 2);
  }
  if (flags.keyEnv !== undefined && flags.keyEnv !== "" && !isEnvVarName(flags.keyEnv)) {
    throw new CliError(`--key-env: ${KEY_ENV_ERROR}`, 2);
  }
  if (yes) {
    // Fail before anything with side effects (installing a memory provider) has happened.
    const missing = missingForYes(flags, existing);
    if (missing.length > 0) {
      throw new CliError(`--yes needs these flags because there is no config to take them from:\n  ${missing.join("\n  ")}`);
    }
  }

  const prompter = createPrompter(deps.stdin, deps.stdout);
  try {
    // 1. Memory provider.
    const memoryName = await chooseMemory(values.memory, yes, existing, prompter);
    const memorySettings = existing?.memory.settings ?? {};
    let provider: MemoryProvider | undefined;
    if (memoryName !== "none") {
      try {
        provider = (deps.createMemoryProvider ?? createMemoryProvider)(memoryName, memorySettings[memoryName] ?? {});
      } catch (e) {
        throw new CliError(errorMessage(e));
      }
      const options: Record<string, string | boolean> = {
        ...(values.business !== undefined ? { business: values.business } : {}),
        ...(values.agent !== undefined ? { agent: values.agent } : {}),
        ...(values.semantic === true ? { semantic: true } : {}),
      };
      try {
        await provider.setup(prompter, { yes, cwd: deps.cwd, options });
      } catch (e) {
        throw new CliError(`Memory setup failed: ${errorMessage(e)}\nNo config was written.`);
      }
    } else {
      out("Memory is off (provider none); skipping memory setup.");
    }

    // 2. LLM.
    const llm = await resolveLlm(flags, existing, yes, prompter);
    if (llm.apiKeyEnv !== "" && (deps.env[llm.apiKeyEnv] ?? "") === "") {
      warn(`The environment variable ${llm.apiKeyEnv} is not set in this shell. Set it before you run karsa chat or karsa run.`);
    }

    // 3. Write the config.
    const config = buildConfig(existing, llm, memoryName, memorySettings);
    try {
      parseConfig(stringifyConfig(config), { defaultMemoryProvider: defaultMemoryProviderName });
    } catch (e) {
      throw new CliError(e instanceof ConfigError ? e.message : errorMessage(e));
    }
    if (fileExists && !yes) {
      const replace = await prompter.confirm(`A config already exists at ${path}. Replace it?`, false);
      if (!replace) {
        out("Config left unchanged.");
        return 0;
      }
    }
    try {
      await writeConfig(path, config);
    } catch (e) {
      throw new CliError(`Could not write ${path}: ${errorMessage(e)}`);
    }
    out(`Config written to ${path}.`);
    out("");
    out("Next steps:");
    out("  karsa doctor   check that everything is in place");
    out("  karsa chat     start chatting");
    return 0;
  } finally {
    prompter.close();
  }
}

async function chooseMemory(
  flag: string | undefined,
  yes: boolean,
  existing: Config | undefined,
  prompter: ReturnType<typeof createPrompter>,
): Promise<string> {
  if (flag !== undefined) return flag;
  const fallback = existing?.memory.provider ?? defaultMemoryProviderName;
  if (yes) return fallback;
  return prompter.choose("Memory provider?", memoryProviderNames, memoryProviderNames.includes(fallback) ? fallback : defaultMemoryProviderName);
}

async function resolveLlm(
  flags: Flags,
  existing: Config | undefined,
  yes: boolean,
  prompter: ReturnType<typeof createPrompter>,
): Promise<LlmAnswers> {
  const old = existing?.llm;
  const providerDefault: LlmProviderName = old?.provider ?? "openai-compat";
  let provider: LlmProviderName;
  if (flags.provider !== undefined && isProvider(flags.provider)) provider = flags.provider;
  else if (yes) provider = providerDefault;
  else provider = (await prompter.choose("LLM provider?", LLM_PROVIDERS, providerDefault)) as LlmProviderName;
  const sameProvider = old?.provider === provider;

  let model = flags.model;
  if (model === undefined) {
    const def = sameProvider ? old?.model : undefined;
    model = yes ? def : await prompter.input("Model id?", def);
  }
  if (model === undefined || model.trim() === "") throw new CliError("A model id is required (--model <id>).");

  let baseUrl: string | undefined;
  if (provider === "openai-compat") {
    const def = sameProvider ? old?.baseUrl : undefined;
    baseUrl = flags.baseUrl ?? (yes ? def : await prompter.input("API base URL (for example https://api.openai.com/v1)?", def));
    if (baseUrl === undefined || baseUrl.trim() === "") throw new CliError("A base URL is required for openai-compat (--base-url <url>).");
  } else if (flags.baseUrl !== undefined && flags.baseUrl.trim() !== "") {
    baseUrl = flags.baseUrl;
  } else if (sameProvider) {
    baseUrl = old?.baseUrl;
  }

  const keyDefault = sameProvider ? old?.apiKeyEnv : provider === "anthropic" ? "ANTHROPIC_API_KEY" : undefined;
  let apiKeyEnv: string;
  if (flags.keyEnv !== undefined) {
    apiKeyEnv = flags.keyEnv;
  } else if (yes) {
    apiKeyEnv = keyDefault ?? "";
  } else {
    const hint =
      provider === "openai-compat"
        ? "Name of the environment variable that holds the API key (empty for a local server without a key)?"
        : "Name of the environment variable that holds the API key?";
    for (;;) {
      apiKeyEnv = await prompter.input(hint, keyDefault);
      if (apiKeyEnv === "" || isEnvVarName(apiKeyEnv)) break;
      prompter.info(KEY_ENV_ERROR);
    }
  }
  if (provider === "anthropic" && apiKeyEnv === "") throw new CliError("The anthropic provider needs --key-env <NAME>.");
  return { provider, model: model.trim(), ...(baseUrl !== undefined ? { baseUrl: baseUrl.trim() } : {}), apiKeyEnv };
}

function buildConfig(
  existing: Config | undefined,
  answers: LlmAnswers,
  memoryName: string,
  memorySettings: Record<string, Record<string, unknown>>,
): Config {
  const keepExtras = existing?.llm.provider === answers.provider;
  const llm: LlmConfig = {
    ...(keepExtras && existing ? pickExtras(existing.llm) : {}),
    provider: answers.provider,
    model: answers.model,
    apiKeyEnv: answers.apiKeyEnv,
    ...(answers.baseUrl !== undefined ? { baseUrl: answers.baseUrl } : {}),
  };
  return {
    llm,
    limits: existing?.limits ?? { maxTurns: DEFAULT_MAX_TURNS },
    bash: existing?.bash ?? { timeoutS: DEFAULT_TIMEOUT_S, maxTimeoutS: DEFAULT_MAX_TIMEOUT_S, envPassthrough: [] },
    memory: { provider: memoryName, settings: memorySettings },
    permissions: existing?.permissions ?? { rules: [] },
    pricing: existing?.pricing ?? {},
    skills: existing?.skills ?? { ...DEFAULT_SKILLS },
    review: existing?.review ?? { ...DEFAULT_REVIEW },
  };
}

/** Optional LLM keys worth keeping when the provider does not change. */
function pickExtras(llm: LlmConfig): Partial<LlmConfig> {
  const { provider: _p, model: _m, baseUrl: _b, apiKeyEnv: _k, ...rest } = llm;
  return rest;
}
