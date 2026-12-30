// Writing the model settings: what `karsa setup` and the app's setup screen share, and the app's side of
// it (which key belongs to which endpoint, listing models, saving). No key is ever put in an error.

import { access, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import {
  cleartextWarning,
  configPath,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_MAX_TIMEOUT_S,
  DEFAULT_MAX_TURNS,
  DEFAULT_REVIEW,
  DEFAULT_SKILLS,
  DEFAULT_TIMEOUT_S,
  loadConfig,
  parseConfig,
  resolveHome,
  stringifyConfig,
  writeConfig,
  type Config,
  type LlmConfig,
  type LlmProviderName,
} from "../../config";
import { keyCheckStatus } from "../../llm";
import { memoryConfigOptions } from "../../memory";
import { writePrivateFile } from "../../shared/atomic-file";
import { CliError, errorMessage, type CliDeps, type Env } from "../deps";
import { envFilePath, mergeHomeEnv, saveEnvVar } from "../store/env-file";
import { classifyModelFetchError, fetchProviderModels, offerable, type ModelFetchFailure } from "./model-catalog";
import { ANTHROPIC_URL, endpoint, matchPreset, PRESETS, type ProviderPreset } from "./provider-presets";
import { buildVariantLlmConfig, fallbackLlmConfig, llmEndpoint } from "./session-llm";

export interface LlmAnswers {
  provider: LlmProviderName;
  model: string;
  baseUrl?: string;
  apiKeyEnv: string;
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
export function pinSections(before: LlmConfig, config: Config): { config: Config; pinned: string[] } {
  const after = config.llm;
  const pinned: string[] = [];
  const pin = <T extends { provider?: LlmProviderName; baseUrl?: string; apiKeyEnv?: string }>(
    section: T,
    name: string,
    written = "base_url is",
  ): T => {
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
    pinned.push(`${name} has its own key variable (${key}), so it stays on ${new URL(baseUrl).host}: the old ${written} written into it.`);
    return { ...section, baseUrl, ...(was.provider !== now.provider ? { provider: was.provider } : {}) };
  };
  const review = pin(config.review, "[review]", config.review.model === undefined ? "base_url and model are" : "base_url is");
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
export function pickExtras(llm: LlmConfig): Partial<LlmConfig> {
  const { provider: _p, model: _m, baseUrl: _b, apiKeyEnv: _k, ...rest } = llm;
  return rest;
}

/** What to say when a change to `provider` leaves settings of `old` behind; `undefined` when none are lost. */
export function droppedNotice(old: LlmConfig, provider: LlmProviderName): string | undefined {
  if (old.provider === provider || Object.keys(pickExtras(old)).length === 0) return undefined;
  return (
    `The provider changed from ${old.provider} to ${provider}: the previous [[llm.fallback]] entries and provider-specific [llm] settings ` +
    `(context window, max tokens, timeouts, ...) were not carried over. They are in config.toml.bak.`
  );
}

/** Fails when `config` would not load again. */
export function checkConfig(config: Config): void {
  try {
    parseConfig(stringifyConfig(config), memoryConfigOptions);
  } catch (e) {
    throw new CliError(errorMessage(e));
  }
}

/** Writes `config`. The file it replaces, valid or not, is kept; returns where. */
export async function replaceConfig(path: string, config: Config, exists: boolean): Promise<string | undefined> {
  const backup = exists ? `${path}.bak` : undefined;
  if (backup !== undefined) {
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
  return backup;
}

// ---- The app's setup screen -------------------------------------------------------------------------

/** The preset for any other OpenAI-compatible server: the request names its address. */
const CUSTOM = "custom";
const CUSTOM_KEY_ENV = "KARSA_CUSTOM_API_KEY";
const LIST_TIMEOUT_MS = 10_000;
/** How much of those a key check may take. */
const CHECK_TIMEOUT_MS = 5_000;

export interface LlmSetupInput {
  /** A name in {@link PRESETS}, or `custom`. */
  preset: string;
  model: string;
  /** Without one, a key already stored or in the environment is used, for its own endpoint only. */
  apiKey?: string;
  /** Required for `custom`; replaces the preset's address otherwise. */
  baseUrl?: string;
}

/** A refused setup request. `exitCode` is the HTTP status, `code` what the app can act on. */
export class LlmSetupError extends CliError {
  constructor(
    message: string,
    status: number,
    readonly code: string,
  ) {
    super(message, status);
    this.name = "LlmSetupError";
  }
}

interface SetupFiles {
  home: string;
  path: string;
  exists: boolean;
  /** `undefined` when there is no config, or none that loads. */
  config?: Config;
  /** What the shell set itself; it wins over `<home>/.env`. */
  shellEnv: Env;
  /** `shellEnv` over what `<home>/.env` holds now. */
  env: Env;
}

async function readSetupFiles(deps: CliDeps): Promise<SetupFiles> {
  const shellEnv = deps.shellEnv ?? deps.env;
  const home = resolveHome(shellEnv, deps.homedir ?? homedir());
  const path = configPath(home);
  const env = await mergeHomeEnv(home, shellEnv);
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  const config = exists ? await loadConfig(path, memoryConfigOptions).catch(() => undefined) : undefined;
  return { home, path, exists, shellEnv, env, ...(config ? { config } : {}) };
}

/**
 * Whether the custom variable, as the shell sets it, may go to this `custom` address: before there is a
 * config file, or where a section that names the variable already sends it. Nothing else says whose it is.
 */
function shellCustomKeyFits(files: SetupFiles, target: string): boolean {
  if (!files.exists) return true;
  const config = files.config;
  if (!config) return false; // A file that does not load names no address.
  return [config.llm, ...(config.llm.fallbacks ?? []), config.review].some((section) => {
    if (section.apiKeyEnv !== CUSTOM_KEY_ENV) return false;
    // The address as a session resolves it.
    const { provider, baseUrl } = buildVariantLlmConfig(config.llm, { provider: section.provider, baseUrl: section.baseUrl });
    return provider === "openai-compat" && endpoint(provider, baseUrl) === target;
  });
}

/** The variable that holds the key for this address; "" when none may be used there. */
function keyVariable(
  files: SetupFiles,
  preset: ProviderPreset | undefined,
  baseUrl: string | undefined,
  submitted: boolean,
): string {
  const provider = preset?.provider ?? "openai-compat";
  const target = endpoint(provider, baseUrl);
  const old = files.config?.llm;
  // A key never follows a changed base URL: only the configured and the preset's own address have one.
  if (old?.provider === provider && endpoint(provider, old.baseUrl) === target && old.apiKeyEnv !== "") return old.apiKeyEnv;
  if (preset && preset.apiKeyEnv !== "" && endpoint(provider, preset.baseUrl) === target) return preset.apiKeyEnv;
  if (!preset && (files.shellEnv[CUSTOM_KEY_ENV] ?? "") !== "" && shellCustomKeyFits(files, target)) return CUSTOM_KEY_ENV;
  return submitted ? CUSTOM_KEY_ENV : "";
}

function cleanKey(raw: string | undefined): string | undefined {
  const key = raw?.trim();
  if (!key) return undefined;
  // Printable ASCII only: anything else is a bad paste, and no HTTP header can carry it.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new LlmSetupError("the API key holds a space, a line break or another character that no key has", 400, "bad_key");
  }
  return key;
}

function cleanBaseUrl(raw: string | undefined): string | undefined {
  const url = raw?.trim();
  if (!url) return undefined;
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new LlmSetupError("the base URL must be an http:// or https:// URL", 400, "bad_base_url");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new LlmSetupError("the base URL must not hold a user name or password; give the key as the API key", 400, "bad_base_url");
  }
  return url;
}

/** As in `karsa setup`: a preset without an address of its own keeps the configured one. */
function presetBaseUrl(preset: ProviderPreset, old: LlmConfig | undefined): string | undefined {
  return preset.baseUrl ?? (old?.provider === preset.provider ? old.baseUrl : undefined);
}

/** What a request would use: the endpoint, the key variable the config would name and the key itself. */
function resolveTarget(files: SetupFiles, input: Omit<LlmSetupInput, "model">) {
  const preset = PRESETS.find((p) => p.name === input.preset);
  if (!preset && input.preset !== CUSTOM) throw new LlmSetupError("unknown provider preset", 400, "unknown_preset");
  const submitted = cleanKey(input.apiKey);
  const given = cleanBaseUrl(input.baseUrl);
  const provider = preset?.provider ?? "openai-compat";
  const old = files.config?.llm;
  const baseUrl = given ?? (preset ? presetBaseUrl(preset, old) : undefined);
  if (!preset && baseUrl === undefined) throw new LlmSetupError("the custom provider needs a base URL", 400, "bad_base_url");

  const apiKeyEnv = keyVariable(files, preset, baseUrl, submitted !== undefined);
  const fromShell = apiKeyEnv === "" ? "" : (files.shellEnv[apiKeyEnv] ?? "").trim();
  if (submitted !== undefined && fromShell !== "" && fromShell !== submitted) {
    const usedWithoutOne = keyVariable(files, preset, baseUrl, false) === apiKeyEnv;
    throw new LlmSetupError(
      `${apiKeyEnv} is set in the environment Karsa was started from, and that wins over a saved key. ` +
        (usedWithoutOne ? "Unset it, or send no key to use it." : "Unset it to use a different key here."),
      409,
      "env_key",
    );
  }
  const apiKey = submitted ?? (apiKeyEnv === "" ? "" : (files.env[apiKeyEnv] ?? ""));
  if (preset && preset.apiKeyEnv !== "" && apiKey === "") {
    throw new LlmSetupError("this provider needs an API key", 400, "key_required");
  }
  // A key is only checked with the preset's own provider, and only when it is about to go there.
  const keyCheckUrl = preset && endpoint(provider, baseUrl) === endpoint(provider, preset.baseUrl) ? preset.keyCheckUrl : undefined;
  return { provider, baseUrl, apiKeyEnv, apiKey, submitted, keyCheckUrl };
}

export interface SetupProvider {
  id: string;
  needsKey: boolean;
  /** A key can be used without typing one. */
  hasKey: boolean;
  /** This is what the config uses now. */
  current?: true;
  /** The configured address, on the current entry. */
  baseUrl?: string;
}

/** `url`, unless it holds something that could be a credential. */
function withoutSecrets(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { username, password, search, hash } = new URL(url);
  return username || password || search || hash ? undefined : url;
}

export async function setupProviders(deps: CliDeps): Promise<SetupProvider[]> {
  const files = await readSetupFiles(deps);
  const old = files.config?.llm;
  const current = old ? (matchPreset(old.provider, old.baseUrl)?.name ?? CUSTOM) : undefined;
  const configured = withoutSecrets(old?.baseUrl);
  return [...PRESETS, undefined].map((preset) => {
    const id = preset?.name ?? CUSTOM;
    // The address a request without `baseUrl` would use; for custom, the configured one when it is current.
    const baseUrl = preset ? presetBaseUrl(preset, old) : current === CUSTOM ? old?.baseUrl : undefined;
    const name = keyVariable(files, preset, baseUrl, false);
    return {
      id,
      needsKey: preset !== undefined && preset.apiKeyEnv !== "",
      hasKey: name !== "" && (files.env[name] ?? "") !== "",
      ...(id === current ? { current: true as const, ...(configured !== undefined ? { baseUrl: configured } : {}) } : {}),
    };
  });
}

const LIST_ERRORS: Record<ModelFetchFailure["reason"], string> = {
  auth: "the provider refused this API key",
  unsupported: "this server has no model list at that address",
  rate_limit: "the provider is limiting requests; try again shortly",
  http: "the provider answered with an error",
  timeout: "the provider did not answer in time",
  invalid_response: "the provider's answer could not be read",
  network: "the provider could not be reached",
};

/**
 * OpenRouter and Vercel list their models to anyone, so the key is first shown to an address that wants
 * one. Only a refusal counts; anything else leaves it to what follows. Returns the time taken, in ms.
 */
async function refuseBadKey(deps: CliDeps, { keyCheckUrl: url, apiKey }: ReturnType<typeof resolveTarget>): Promise<number> {
  if (url === undefined) return 0;
  const started = performance.now();
  const ask = deps.checkKey ?? ((q) => keyCheckStatus(q.url, q.apiKey, undefined, q.timeoutMs));
  const status = await ask({ url, apiKey, timeoutMs: CHECK_TIMEOUT_MS }).catch(() => undefined);
  if (status === 401 || status === 403) throw new LlmSetupError(LIST_ERRORS.auth, 422, "auth");
  return Math.round(performance.now() - started);
}

export async function listSetupModels(deps: CliDeps, input: Omit<LlmSetupInput, "model">): Promise<string[]> {
  const target = resolveTarget(await readSetupFiles(deps), input);
  const { provider, baseUrl, apiKey } = target;
  const spent = await refuseBadKey(deps, target);
  try {
    const query = { provider, ...(baseUrl !== undefined ? { baseUrl } : {}), apiKey };
    return (await fetchProviderModels(deps, query, LIST_TIMEOUT_MS - spent)).filter(offerable);
  } catch (e) {
    // Only the category: the provider's own words may quote the request.
    const { reason } = classifyModelFetchError(e);
    throw new LlmSetupError(LIST_ERRORS[reason], 422, reason);
  }
}

export interface LlmSetupSaved {
  path: string;
  backup?: string;
  /** What the user should know about the save: settings dropped or changed, a key sent unencrypted. */
  notices: string[];
}

/** Keeps the config as it was before the app first replaced it: `.bak` only holds the one before the last save. */
async function keepFirstConfig(path: string): Promise<void> {
  const copy = `${path}.before-app`;
  const kept = await access(copy).then(
    () => true,
    () => false,
  );
  if (kept) return;
  try {
    await writePrivateFile(copy, await readFile(path, "utf8"));
  } catch (e) {
    throw new CliError(`Could not save the previous config as ${copy}: ${errorMessage(e)}\nThe config was left unchanged.`);
  }
}

/** Saves the key to `<home>/.env` and returns how to take that back. */
async function saveKey(home: string, name: string, value: string): Promise<() => Promise<void>> {
  const path = envFilePath(home);
  try {
    const before = await readFile(path, "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    });
    await saveEnvVar(home, name, value);
    return () => (before === undefined ? rm(path, { force: true }) : writePrivateFile(path, before));
  } catch (e) {
    throw new LlmSetupError(`Could not save ${name} to ${path}: ${errorMessage(e)}\nNothing was changed.`, 500, "save_failed");
  }
}

/**
 * Kept `[[llm.fallback]]` entries and `[review]` send the conversation where they did before: names the
 * hosts among them that are not the chosen one.
 */
function otherHostsNotice(config: Config, path: string): string | undefined {
  const hostOf = (llm: LlmConfig) => (URL.canParse(llmEndpoint(llm)) ? new URL(llmEndpoint(llm)).host : undefined);
  const chosen = hostOf(config.llm);
  const others = (sections: LlmConfig[]) =>
    [...new Set(sections.map(hostOf))].filter((host) => host !== undefined && host !== chosen).join(", ");
  const { review } = config;
  const fallback = others((config.llm.fallbacks ?? []).map((f) => fallbackLlmConfig(config.llm, f)));
  // A review that is off sends nothing.
  const reviewed = review.enabled
    ? others([buildVariantLlmConfig(config.llm, { provider: review.provider, baseUrl: review.baseUrl })])
    : "";
  const found = [
    ...(fallback ? [{ to: `${fallback} when the main provider fails ([[llm.fallback]])`, remove: "those [[llm.fallback]] entries" }] : []),
    ...(reviewed ? [{ to: `${reviewed} during review ([review])`, remove: "the provider, model, base_url and api_key_env lines of [review]" }] : []),
  ];
  if (found.length === 0) return undefined;
  return (
    `The conversation can still be sent to ${found.map((f) => f.to).join(" and to ")}. ` +
    `Nothing was removed; to stop this, edit ${path} and remove ${found.map((f) => f.remove).join(" and ")}.`
  );
}

async function save(deps: CliDeps, input: LlmSetupInput): Promise<LlmSetupSaved> {
  const files = await readSetupFiles(deps);
  const { path, config: existing } = files;
  if (files.exists && !existing) {
    throw new LlmSetupError(
      `The existing config at ${path} is not valid, so it is not overwritten. Fix or move that file first.`,
      409,
      "invalid_config",
    );
  }
  const target = resolveTarget(files, input);
  const { provider, baseUrl, apiKeyEnv, submitted } = target;
  const model = input.model.trim();
  if (model === "") throw new LlmSetupError("a model id is required", 400, "bad_model");
  await refuseBadKey(deps, target);

  const built = buildConfig(
    existing,
    { provider, model, apiKeyEnv, ...(baseUrl !== undefined ? { baseUrl } : {}) },
    existing?.memory.provider ?? "none",
    existing?.memory.settings ?? {},
  );
  const { config, pinned } = existing ? pinSections(existing.llm, built) : { config: built, pinned: [] };
  checkConfig(config);
  const notices = [
    ...pinned,
    existing && droppedNotice(existing.llm, provider),
    cleartextWarning(baseUrl),
    otherHostsNotice(config, path),
  ].filter((notice) => typeof notice === "string");
  if (files.exists) await keepFirstConfig(path);
  // The key goes first: if it cannot be saved nothing has changed, and if the config cannot be, it goes back.
  const takeBack = submitted === undefined ? undefined : await saveKey(files.home, apiKeyEnv, submitted);
  let backup: string | undefined;
  try {
    backup = await replaceConfig(path, config, files.exists);
  } catch (e) {
    await takeBack?.();
    throw e;
  }
  return { path, notices, ...(backup !== undefined ? { backup } : {}) };
}

let saving: Promise<unknown> = Promise.resolve();

/**
 * Writes the key, when one is given, and the config, keeping the old one as config.toml.bak and the one
 * from before the app as config.toml.before-app.
 */
export function saveLlmSetup(deps: CliDeps, input: LlmSetupInput): Promise<LlmSetupSaved> {
  // One after another: both files are read and rewritten whole.
  const done = saving.then(() => save(deps, input));
  saving = done.catch(() => {});
  return done;
}
