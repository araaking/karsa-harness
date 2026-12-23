// `karsa setup`: memory provider, LLM settings, then `config.toml`.

import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import {
  ConfigError,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_MAX_TIMEOUT_S,
  DEFAULT_MAX_TURNS,
  DEFAULT_REVIEW,
  DEFAULT_SKILLS,
  DEFAULT_TIMEOUT_S,
  LLM_PROVIDERS,
  cleartextWarning,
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
} from "../../config";
import { writePrivateFile } from "../../shared/atomic-file";
import { listModelIds } from "../../llm";
import {
  createMemoryProvider,
  defaultMemoryProviderName,
  memoryConfigOptions,
  memoryProviderDescriptions,
  memoryProviderNames,
  type MemoryProvider,
} from "../../memory";
import { CliError, errorMessage, type CliDeps } from "../deps";
import { serverFolders } from "../session/session-toolset";
import { envFilePath, saveEnvVar } from "../store/env-file";
import { createPrompter } from "../ui/io";
import { PromptCancelledError, renderBanner, renderStep, style } from "../ui/prompt-ui";
import { disableMode } from "../ui/terminal-state";

export const SETUP_HELP = `Usage: karsa setup [options]

Chooses the memory provider, asks which model to use, and writes config.toml. Everything
else in an existing config (limits, bash, permissions, [compaction], [mode], [ui], [subagent],
[telegram], [verify], [notify], [instructions], [mcp], pricing, skills, review and the LLM fallback chain) is kept as it is; only
the answered keys change. The previous file is saved as config.toml.bak before it is replaced.
An existing config that does not validate is never overwritten unless you pass --force.
Interactively you pick a provider preset and then a model from the list the provider
returns; typing is only a fallback (the custom preset, or a provider whose model list
cannot be fetched). Anything you pass as a flag is not asked. Use --yes to accept
defaults and never ask.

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
                          A variable is never carried over to a new base URL: with --yes
                          name it again when the base URL changes. [review] and fallback
                          entries with a variable of their own keep the old base URL.
      --force             Replace an existing config that is not valid (it is saved as
                          config.toml.bak first; its values are not carried over)
  -h, --help              Show this help

The API key is never written into config.toml. During interactive setup you can paste it
directly to save it in ~/.karsa/.env (mode 0600 on POSIX), or set the environment variable
yourself before you run karsa chat. A key saved there can be replaced by running setup again.
Ctrl+C (or Ctrl+D) cancels setup without writing config.toml.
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
  force: { type: "boolean" },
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

/**
 * Provider presets for interactive setup: picking one fills in the provider, base URL and
 * the conventional API-key variable name, so nothing has to be typed. The endpoint and
 * variable pairs mirror the provider registry in hermes-agent (`hermes_cli/auth.py`).
 */
interface ProviderPreset {
  name: string;
  provider: LlmProviderName;
  baseUrl?: string;
  apiKeyEnv: string;
  hint: string;
}

const PRESETS: readonly ProviderPreset[] = [
  { name: "anthropic", provider: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", hint: "Anthropic (Claude)" },
  { name: "openrouter", provider: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", hint: "OpenRouter, incl. Hermes models" },
  { name: "openai", provider: "openai-compat", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", hint: "OpenAI API" },
  { name: "deepseek", provider: "openai-compat", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", hint: "DeepSeek" },
  { name: "ollama", provider: "openai-compat", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "", hint: "Ollama on this machine (no key)" },
  { name: "lmstudio", provider: "openai-compat", baseUrl: "http://127.0.0.1:1234/v1", apiKeyEnv: "", hint: "LM Studio on this machine (no key)" },
  { name: "vercel", provider: "openai-compat", baseUrl: "https://ai-gateway.vercel.sh/v1", apiKeyEnv: "AI_GATEWAY_API_KEY", hint: "Vercel AI Gateway (incl. Token Pass)" },
];

const CUSTOM_PRESET_LABEL = "custom (type provider, base URL, and model yourself)";

function presetLabel(p: ProviderPreset): string {
  return `${p.name} — ${p.hint}`;
}

function matchPreset(provider: LlmProviderName | undefined, baseUrl: string | undefined): ProviderPreset | undefined {
  if (provider === undefined) return undefined;
  return PRESETS.find((p) => p.provider === provider && (p.baseUrl === undefined || p.baseUrl === baseUrl));
}

function isProvider(v: string): v is LlmProviderName {
  return (LLM_PROVIDERS as readonly string[]).includes(v);
}

const ANTHROPIC_URL = "https://api.anthropic.com";

/** Two spellings of one endpoint compare equal; no base URL means the provider's own API. */
function endpoint(provider: LlmProviderName, baseUrl: string | undefined): string {
  const url = baseUrl ?? (provider === "anthropic" ? ANTHROPIC_URL : "");
  if (!URL.canParse(url)) return url;
  const { protocol, host, pathname, search } = new URL(url);
  return `${protocol}//${host}${pathname.replace(/\/+$/, "")}${search}`;
}

/**
 * The key variable that may be used for this endpoint without being asked for: the configured one for
 * the configured endpoint, else a preset's own for the preset's endpoint. `undefined` for any other
 * host, so that a key never follows a changed base URL to someone else.
 */
function keyEnvFor(provider: LlmProviderName, baseUrl: string | undefined, old: LlmConfig | undefined): string | undefined {
  const target = endpoint(provider, baseUrl);
  if (old?.provider === provider && endpoint(provider, old.baseUrl) === target) return old.apiKeyEnv;
  return PRESETS.find((p) => p.provider === provider && endpoint(provider, p.baseUrl) === target)?.apiKeyEnv;
}

/** What `--yes` cannot fill in, as flag names. Empty means the flags and any existing config are enough. */
function missingForYes(flags: Flags, existing: Config | undefined): string[] {
  const missing: string[] = [];
  const provider = flags.provider ?? existing?.llm.provider;
  if (provider === undefined) missing.push("--provider <openai-compat|anthropic>");
  if (flags.model === undefined && !(provider !== undefined && existing?.llm.provider === provider)) missing.push("--model <id>");
  const sameProvider = existing?.llm.provider === provider;
  if (provider === "openai-compat" && flags.baseUrl === undefined && !(sameProvider && existing?.llm.baseUrl)) {
    missing.push("--base-url <url>");
  }
  if (flags.keyEnv !== undefined) return missing;
  if (provider === "openai-compat" && !sameProvider) {
    missing.push('--key-env <NAME> (use "" for a local server without a key)');
  } else if (provider !== undefined && flags.baseUrl !== undefined && keyEnvFor(provider as LlmProviderName, flags.baseUrl, existing?.llm) === undefined) {
    const none = provider === "openai-compat" ? '; use "" for a server without a key' : "";
    missing.push(`--key-env <NAME> (this base URL has no key variable yet, and another one's is not sent to a new host${none})`);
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
  } catch {
    fileExists = false;
  }
  if (fileExists) {
    try {
      existing = await loadConfig(path, memoryConfigOptions);
    } catch (e) {
      // An invalid config used to be treated as absent and silently overwritten, losing every
      // setting in it. Refuse instead; --force replaces it (after saving config.toml.bak).
      if (values.force !== true) {
        throw new CliError(
          `The existing config at ${path} is not valid, so setup will not overwrite it:\n  ${errorMessage(e)}\n` +
            `Fix the file, or run \`karsa setup --force\` to replace it (a copy is saved as config.toml.bak).`,
        );
      }
      warn(`The existing config is not valid and its values are not carried over (--force): ${errorMessage(e)}`);
    }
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
      throw new CliError(`--yes needs these flags (the existing config does not give them):\n  ${missing.join("\n  ")}`);
    }
  }

  const color = deps.stdout.isTTY === true && deps.env.NO_COLOR === undefined;
  const s = style(color);
  // Ctrl+C at a prompt, SIGINT, SIGTERM and SIGHUP all cancel the run; nothing is written after that.
  const cancel = new AbortController();
  const offSignals = deps.interrupts?.(() => cancel.abort());
  const prompter = createPrompter(deps.stdin, deps.stdout, { color, cancel });
  try {
    if (!yes) {
      out(renderBanner("Karsa Setup", "Keys go to env or ~/.karsa/.env (never config.toml).", color));
      out(renderStep(1, 3, "Memory", color));
    }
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
        const setupOptions = { yes, cwd: deps.cwd, options, env: { ...deps.env }, folders: serverFolders(deps, home) };
        await unlessCancelled(provider.setup(prompter, setupOptions), cancel.signal);
      } catch (e) {
        if (e instanceof PromptCancelledError) throw e;
        throw new CliError(`Memory setup failed: ${errorMessage(e)}\nNo config was written.`);
      }
    } else {
      out("Memory is off (provider none); skipping memory setup.");
    }

    // 2. LLM.
    if (!yes) out(renderStep(2, 3, "LLM provider", color));
    const pendingSecrets: { name: string; value: string }[] = [];
    const llm = await unlessCancelled(resolveLlm(flags, existing, yes, prompter, deps, home, pendingSecrets, warn), cancel.signal);
    const keySet =
      llm.apiKeyEnv === "" ||
      (deps.env[llm.apiKeyEnv] ?? "") !== "" ||
      pendingSecrets.some((entry) => entry.name === llm.apiKeyEnv && entry.value !== "");
    const keyMissing = !keySet;
    if (keyMissing) {
      warn(`The environment variable ${llm.apiKeyEnv} is not set in this shell. Set it before you run karsa chat or karsa run.`);
    }

    // 3. Write the config.
    if (!yes) out(renderStep(3, 3, "Save config", color));
    const built = buildConfig(existing, llm, memoryName, memorySettings);
    const { config, pinned } = existing ? pinSections(existing.llm, built) : { config: built, pinned: [] };
    for (const line of pinned) out(line);
    if (existing !== undefined && existing.llm.provider !== llm.provider && Object.keys(pickExtras(existing.llm)).length > 0) {
      warn(
        `The provider changed from ${existing.llm.provider} to ${llm.provider}: the previous [[llm.fallback]] entries and provider-specific [llm] settings ` +
          `(context window, max tokens, timeouts, ...) were not carried over. They are in config.toml.bak.`,
      );
    }
    try {
      parseConfig(stringifyConfig(config), memoryConfigOptions);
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
    // The last point where a cancel still leaves everything as it was.
    if (cancel.signal.aborted) throw new PromptCancelledError();
    let backup: string | undefined;
    if (fileExists) {
      // Always keep the file being replaced, valid or not (--yes and --force included).
      backup = `${path}.bak`;
      try {
        await writePrivateFile(backup, await readFile(path, "utf8"));
      } catch (e) {
        throw new CliError(`Could not save the previous config as ${backup}: ${errorMessage(e)}\nThe config was left unchanged.`);
      }
    }
    try {
      await writeConfig(path, config);
    } catch (e) {
      throw new CliError(`Could not write ${path}: ${errorMessage(e)}`);
    }
    let savedEnvPath: string | undefined;
    for (const secret of pendingSecrets) {
      try {
        savedEnvPath = await saveEnvVar(home, secret.name, secret.value);
      } catch (e) {
        throw new CliError(`Config was written, but could not save ${secret.name}: ${errorMessage(e)}`);
      }
    }
    out(`${s.green("✓")} Config written to ${path}.`);
    if (savedEnvPath !== undefined) out(`${s.green("✓")} API key saved to ${savedEnvPath}.`);
    if (backup !== undefined) out(`The previous config was saved as ${backup}.`);
    out("");
    out(s.bold("Next steps:"));
    if (keyMissing) {
      const isWin = (deps.platform ?? process.platform) === "win32";
      if (isWin) {
        out(`  setx ${llm.apiKeyEnv} "<your-key>"        # permanent (reopen terminal), or:`);
        out(`  $env:${llm.apiKeyEnv}="<your-key>"        # this PowerShell session only`);
      } else {
        out(`  export ${llm.apiKeyEnv}="<your-key>"      # set the API key in this shell`);
      }
    }
    out("  karsa doctor   check that everything is in place");
    out("  karsa chat     start chatting");
    return 0;
  } catch (e) {
    if (e instanceof PromptCancelledError) {
      // The cancel can arrive with the cursor hidden: show it again, on a line of its own.
      if (deps.stdout.isTTY === true) deps.stdout.write(disableMode(deps.stdout, "hiddenCursor"));
      out("\nSetup cancelled; config.toml was not written.");
      return 130;
    }
    throw e;
  } finally {
    offSignals?.();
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
  return prompter.choose(
    "Memory provider?",
    memoryProviderNames,
    memoryProviderNames.includes(fallback) ? fallback : defaultMemoryProviderName,
    memoryProviderDescriptions,
  );
}

type Prompter = ReturnType<typeof createPrompter>;

/** `work`, but a cancel ends the wait even when `work` (an installer, a model listing) ignores it. */
function unlessCancelled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new PromptCancelledError());
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Asks for the name of the key variable until the answer is one (or empty, for no key). */
async function askKeyEnv(prompter: Prompter, provider: LlmProviderName, def: string | undefined): Promise<string> {
  const hint =
    provider === "openai-compat"
      ? "Name of the environment variable that holds the API key (empty for a local server without a key)?"
      : "Name of the environment variable that holds the API key?";
  for (;;) {
    const name = await prompter.input(hint, def);
    if (name === "" || isEnvVarName(name)) return name;
    prompter.info(KEY_ENV_ERROR);
  }
}

/** The typed-everything flow: the "custom" preset, for providers setup does not know. */
async function resolveLlmManual(
  flags: Flags,
  existing: Config | undefined,
  prompter: Prompter,
  warn: (message: string) => void,
): Promise<LlmAnswers> {
  const old = existing?.llm;
  const providerDefault: LlmProviderName = old?.provider ?? "openai-compat";
  const provider = (
    flags.provider !== undefined && isProvider(flags.provider)
      ? flags.provider
      : await prompter.choose("LLM provider?", LLM_PROVIDERS, providerDefault)
  ) as LlmProviderName;
  const sameProvider = old?.provider === provider;

  let model = flags.model;
  if (model === undefined) model = await prompter.input("Model id?", sameProvider ? old?.model : undefined);
  if (model === undefined || model.trim() === "") throw new CliError("A model id is required (--model <id>).");

  let baseUrl: string | undefined;
  if (provider === "openai-compat") {
    const def = sameProvider ? old?.baseUrl : undefined;
    baseUrl = flags.baseUrl ?? (await prompter.input("API base URL (for example https://api.openai.com/v1)?", def));
    if (baseUrl === undefined || baseUrl.trim() === "") throw new CliError("A base URL is required for openai-compat (--base-url <url>).");
  } else if (flags.baseUrl !== undefined && flags.baseUrl.trim() !== "") {
    baseUrl = flags.baseUrl;
  } else if (sameProvider) {
    baseUrl = old?.baseUrl;
  }

  const cleartext = cleartextWarning(baseUrl?.trim());
  if (cleartext !== undefined) warn(cleartext);
  const apiKeyEnv = flags.keyEnv ?? (await askKeyEnv(prompter, provider, keyEnvFor(provider, baseUrl, old)));
  if (provider === "anthropic" && apiKeyEnv === "") throw new CliError("The anthropic provider needs --key-env <NAME>.");
  return { provider, model: model.trim(), ...(baseUrl !== undefined ? { baseUrl: baseUrl.trim() } : {}), apiKeyEnv };
}

/** Numbered preset picker; the preset matching the existing config is the default. `null` means custom. */
async function pickPreset(prompter: Prompter, existing: Config | undefined): Promise<ProviderPreset | null> {
  const labels = [...PRESETS.map(presetLabel), CUSTOM_PRESET_LABEL];
  const old = existing?.llm;
  const matched = old ? matchPreset(old.provider, old.baseUrl) : undefined;
  const def = matched ? presetLabel(matched) : presetLabel(PRESETS[0]!);
  const picked = await prompter.pick("Provider preset?", labels, def);
  return PRESETS.find((p) => presetLabel(p) === picked) ?? null;
}

/**
 * Picks a model from the provider's own list. The current model (when re-running setup)
 * goes first, matching hermes-agent's picker; the last row types the id instead. When the
 * list cannot be fetched, typing the id is the fallback.
 */
async function pickModelFromProvider(
  deps: CliDeps,
  prompter: Prompter,
  provider: LlmProviderName,
  baseUrl: string | undefined,
  apiKeyEnv: string,
  defModel: string | undefined,
): Promise<string> {
  const apiKey = apiKeyEnv === "" ? "" : (deps.env[apiKeyEnv] ?? "");
  if (apiKeyEnv !== "" && apiKey === "") {
    prompter.info(`The environment variable ${apiKeyEnv} is not set, so the model list cannot be fetched.`);
  } else {
    try {
      const ids = deps.listModels
        ? await deps.listModels({ provider, baseUrl, apiKey })
        : await listModelIds(provider, baseUrl, apiKey);
      if (ids.length > 0) {
        const ordered = defModel !== undefined && ids.includes(defModel) ? [defModel, ...ids.filter((id) => id !== defModel)] : ids;
        const customLabel = "custom (type the model id yourself)";
        const picked = await prompter.pick("Model?", [...ordered, customLabel], ordered[0]!);
        if (picked !== customLabel) return picked;
      } else {
        prompter.info("The provider returned no models.");
      }
    } catch (e) {
      if (e instanceof PromptCancelledError) throw e; // Ctrl+C at the picker, not a listing failure.
      prompter.info(`Could not list models (${errorMessage(e)}).`);
    }
  }
  return prompter.input("Model id?", defModel);
}

async function resolveLlm(
  flags: Flags,
  existing: Config | undefined,
  yes: boolean,
  prompter: Prompter,
  deps: CliDeps,
  home: string,
  pendingSecrets: { name: string; value: string }[],
  warn: (message: string) => void,
): Promise<LlmAnswers> {
  const old = existing?.llm;
  // Interactive setup without a provider flag starts from a preset (or the custom flow).
  let preset: ProviderPreset | undefined;
  if (!yes && flags.provider === undefined) {
    preset = (await pickPreset(prompter, existing)) ?? undefined;
    if (preset === undefined) return resolveLlmManual(flags, existing, prompter, warn);
  } else {
    preset = matchPreset(
      (flags.provider as LlmProviderName | undefined) ?? old?.provider ?? "openai-compat",
      flags.baseUrl ?? old?.baseUrl,
    );
  }
  const provider = (flags.provider as LlmProviderName | undefined) ?? preset?.provider ?? old?.provider ?? "openai-compat";
  const sameProvider = old?.provider === provider;

  let baseUrl = flags.baseUrl ?? preset?.baseUrl ?? (sameProvider ? old?.baseUrl : undefined);
  if (provider === "openai-compat") {
    if (baseUrl === undefined && !yes) {
      baseUrl = await prompter.input("API base URL (for example https://api.openai.com/v1)?", sameProvider ? old?.baseUrl : undefined);
    }
    if (baseUrl === undefined || baseUrl.trim() === "") throw new CliError("A base URL is required for openai-compat (--base-url <url>).");
  }

  // Said before a key is pasted or sent anywhere.
  const cleartext = cleartextWarning(baseUrl?.trim());
  if (cleartext !== undefined) warn(cleartext);

  let apiKeyEnv = flags.keyEnv ?? keyEnvFor(provider, baseUrl, old);
  if (apiKeyEnv === undefined) {
    // `missingForYes` normally says this first; no key variable is ever guessed for an unknown host.
    if (yes) throw new CliError("--yes needs --key-env <NAME> for this base URL.");
    apiKeyEnv = await askKeyEnv(prompter, provider, undefined);
  }
  if (provider === "anthropic" && apiKeyEnv === "") throw new CliError("The anthropic provider needs --key-env <NAME>.");

  // On an interactive TTY, let the user paste the key right here (like Hermes/OpenCode) instead of
  // manually running `setx`/`export`. It is saved to `<home>/.env` only once Step 3 confirms.
  let modelDeps = deps;
  if (!yes && prompter.interactive && apiKeyEnv !== "") {
    const isSet = (deps.env[apiKeyEnv] ?? "") !== "";
    // Set, but not by the shell: it comes from `<home>/.env`, which setup itself can rewrite.
    const stored = isSet && deps.shellEnv !== undefined && (deps.shellEnv[apiKeyEnv] ?? "") === "";
    if (isSet && !stored) {
      prompter.info(`${apiKeyEnv} is already set.`);
    } else {
      if (stored) prompter.info(`${apiKeyEnv} is saved in ${envFilePath(home)}.`);
      const entered = await prompter.secret(
        stored
          ? `Paste a new ${apiKeyEnv}, or Enter to keep the saved one:`
          : `Paste ${apiKeyEnv} (saved to ${envFilePath(home)}, Enter to skip):`,
      );
      if (entered !== "") {
        pendingSecrets.push({ name: apiKeyEnv, value: entered });
        modelDeps = { ...deps, env: { ...deps.env, [apiKeyEnv]: entered } };
      }
    }
  }

  let model = flags.model;
  if (model === undefined && !yes) {
    model = await pickModelFromProvider(modelDeps, prompter, provider, baseUrl, apiKeyEnv, sameProvider ? old?.model : undefined);
  }
  if (model === undefined) model = sameProvider ? old?.model : undefined;
  if (model === undefined || model.trim() === "") throw new CliError("A model id is required (--model <id>).");
  return { provider, model: model.trim(), ...(baseUrl !== undefined ? { baseUrl: baseUrl.trim() } : {}), apiKeyEnv };
}

/**
 * The new config: the WHOLE existing config, with only the answered keys overridden (`[llm]`
 * provider/model/base URL/key variable and `[memory]`). Every other section survives, and so do
 * the optional `[llm]` keys and the `[[llm.fallback]]` chain, as long as the provider stays the
 * same; a different provider starts with a clean `[llm]` (setup tells the user).
 */
export function buildConfig(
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
  const base: Config = existing ?? {
    llm,
    limits: { maxTurns: DEFAULT_MAX_TURNS },
    bash: { timeoutS: DEFAULT_TIMEOUT_S, maxTimeoutS: DEFAULT_MAX_TIMEOUT_S, envPassthrough: [], condense: true },
    instructions: { ...DEFAULT_INSTRUCTIONS, files: [...DEFAULT_INSTRUCTIONS.files] },
    memory: { provider: memoryName, settings: memorySettings },
    permissions: { rules: [] },
    pricing: {},
    skills: { ...DEFAULT_SKILLS },
    review: { ...DEFAULT_REVIEW },
  };
  return { ...base, llm, memory: { provider: memoryName, settings: memorySettings } };
}

/**
 * `[review]` and `[[llm.fallback]]` entries without a base URL follow `[llm]`. When setup moves that
 * endpoint, one that names a key variable of its own would hand that key to the new host, so the old
 * endpoint is written into it (BUG-63). Sections on the primary's key, or on none, follow as before.
 */
function pinSections(before: LlmConfig, config: Config): { config: Config; pinned: string[] } {
  const after = config.llm;
  const pinned: string[] = [];
  const pin = <T extends { provider?: LlmProviderName; baseUrl?: string; apiKeyEnv?: string }>(section: T, name: string): T => {
    const key = section.apiKeyEnv;
    if (section.baseUrl !== undefined || !key || key === after.apiKeyEnv) return section;
    const inherited = (llm: LlmConfig) => {
      const provider = section.provider ?? llm.provider;
      return { provider, baseUrl: provider === llm.provider ? llm.baseUrl : undefined };
    };
    const was = inherited(before);
    const now = inherited(after);
    if (was.provider === now.provider && endpoint(was.provider, was.baseUrl) === endpoint(now.provider, now.baseUrl)) return section;
    const baseUrl = was.baseUrl ?? (was.provider === "anthropic" ? ANTHROPIC_URL : undefined);
    if (baseUrl === undefined) return section; // It had no endpoint to stay on.
    pinned.push(`${name} has its own key variable (${key}), so it stays on ${new URL(baseUrl).host}: the old base_url is written into it.`);
    return { ...section, baseUrl, ...(was.provider !== now.provider ? { provider: was.provider } : {}) };
  };
  const review = pin(config.review, "[review]");
  const fallbacks = after.fallbacks?.map((f, i) => pin(f, `[[llm.fallback]] #${i + 1}`));
  return {
    config: {
      ...config,
      llm: fallbacks ? { ...after, fallbacks } : after,
      // A model id belongs to its endpoint: a pinned review keeps the model it ran on.
      review: review === config.review ? review : { ...review, model: review.model ?? before.model },
    },
    pinned,
  };
}

/** Optional LLM keys (and the fallback chain) worth keeping when the provider does not change. */
function pickExtras(llm: LlmConfig): Partial<LlmConfig> {
  const { provider: _p, model: _m, baseUrl: _b, apiKeyEnv: _k, ...rest } = llm;
  return rest;
}
