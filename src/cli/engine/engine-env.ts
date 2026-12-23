// The environment of an engine's child process. It never gets Karsa's keys or anything that looks like
// a secret, and never Claude's own credentials: the engine logs in with what the user set up in it.

import { filterSecretEnv } from "../../core";
import { AGENT_SHELL_ENV } from "../../shared/env-name";

/**
 * Never passed on, `env_passthrough` included: Claude's tokens, and the markers of a Claude Code session
 * Karsa itself may run inside (with them a nested `claude` could use the outer conversation).
 */
const NEVER = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
]);

/** Only with `use_api_key = true`; with them `claude -p` uses the key instead of the subscription. */
const API_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export interface EngineEnvInputs {
  /** The environment without Karsa's configured key variables (`shellBaseEnv`). */
  base: Readonly<Record<string, string | undefined>>;
  /** The environment as it is: where the Anthropic key is read from when `useApiKey`. */
  raw: Readonly<Record<string, string | undefined>>;
  passthrough: readonly string[];
  useApiKey: boolean;
}

export function engineChildEnv(i: EngineEnvInputs): Record<string, string> {
  const out = filterSecretEnv(i.base, i.passthrough);
  for (const name of Object.keys(out)) {
    const upper = name.toUpperCase();
    if (NEVER.has(upper) || (API_KEYS as readonly string[]).includes(upper)) delete out[name];
  }
  if (i.useApiKey) {
    for (const name of API_KEYS) {
      const value = i.raw[name];
      if (value) out[name] = value;
    }
  }
  // Like Karsa's own shells: `karsa estop resume` refuses to run under it.
  out[AGENT_SHELL_ENV] = "1";
  return out;
}
