const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** True when `value` can be the name of an environment variable. */
export function isEnvVarName(value: string): boolean {
  return ENV_NAME.test(value);
}
