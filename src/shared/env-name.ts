const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** True when `value` can be the name of an environment variable. */
export function isEnvVarName(value: string): boolean {
  return ENV_NAME.test(value);
}

/**
 * Set in every shell Karsa starts for the model, for verify commands and for hooks. `karsa estop resume`
 * refuses to run under it.
 */
export const AGENT_SHELL_ENV = "KARSA_AGENT_SHELL";
