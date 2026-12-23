// Secrets and environment handling shared by every session: which variables hold keys, the
// environment a child shell starts from, and the API key lookup.

import type { Config } from "../../config";
import { createSecretRedactor, type SecretRedactor } from "../../core";
import { isEnvVarName } from "../../shared/env-name";
import { CliError, type CliDeps } from "../deps";

/** A child process cannot work without these: an MCP server's `env` may reference one without hiding it. */
const SYSTEM_ENV_NAMES: ReadonlySet<string> = new Set([
  "path", "pathext", "home", "userprofile", "shell", "comspec", "user", "logname", "lang", "lc_all", "term",
  "tmpdir", "tmp", "temp", "systemroot", "windir", "appdata", "localappdata",
]);

/**
 * Environment variable names carrying configured API keys or tokens (primary LLM, fallbacks,
 * review model, Telegram bot, web search, and MCP `headers` / `env` references). Used to strip all configured secrets from shell/verify/MCP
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
  add(config.web?.apiKeyEnv);
  for (const server of Object.values(config.mcp?.servers ?? {})) {
    for (const value of Object.values(server.headers ?? {})) {
      if (value.startsWith("env:")) add(value.slice(4));
    }
    for (const value of Object.values(server.env ?? {})) {
      const name = value.startsWith("env:") ? value.slice(4) : "";
      if (isEnvVarName(name) && !SYSTEM_ENV_NAMES.has(name.toLowerCase())) add(name);
    }
  }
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

/** The redactor of a session (F1-11), knowing the values of the configured secret variables; `undefined` when off. */
export function createSessionRedactor(config: Config, env: CliDeps["env"], hiddenEnv: readonly string[]): SecretRedactor | undefined {
  const mode = config.security?.redact ?? "values";
  if (mode === "off") return undefined;
  const redactor = createSecretRedactor({ patterns: mode === "values+patterns" });
  for (const name of hiddenEnv) {
    const value = env[name];
    if (value) redactor.register(name, value);
  }
  return redactor;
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
