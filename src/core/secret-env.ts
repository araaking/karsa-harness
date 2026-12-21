// One shared notion of "this environment variable looks like a secret", used for every child
// process Karsa starts (the bash tool, `verify`, MCP servers, the memory CLI). Pure functions over
// an env record that the caller passes in: core never reads the process environment itself.

/**
 * Substring match for names that nearly always hold a secret. `AUTH` is matched as a whole
 * `_`/`-`/`.`-delimited word instead (`AUTH_HEADER`, `HTTP_AUTH`, `AUTHORIZATION`) so that
 * `GIT_AUTHOR_NAME` and `XAUTHORITY` keep working.
 */
const SECRET_SUBSTRING = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|COOKIE|DATABASE_URL|PRIVATE/i;
const SECRET_AUTH_WORD = /(?:^|[^A-Za-z0-9])AUTH(?:ORIZATION)?(?:[^A-Za-z0-9]|$)/i;

/** Names that look secret but only point at a local socket/agent; hiding them breaks `git` over ssh. */
const NOT_SECRET: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK"]);

/** Names holding a secret by convention: KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, AUTH, COOKIE, DATABASE_URL, PRIVATE. */
export const SECRET_ENV_NAME: RegExp = new RegExp(`${SECRET_SUBSTRING.source}|${SECRET_AUTH_WORD.source}`, "i");

export function isSecretEnvName(name: string): boolean {
  if (NOT_SECRET.has(name.toUpperCase())) return false;
  return SECRET_SUBSTRING.test(name) || SECRET_AUTH_WORD.test(name);
}

/**
 * A copy of `base` without undefined values and without secret-looking variables, except those named
 * in `passthrough` (compared case-insensitively).
 */
export function filterSecretEnv(
  base: Readonly<Record<string, string | undefined>>,
  passthrough: readonly string[] = [],
): Record<string, string> {
  const allowed = new Set(passthrough.map((n) => n.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (isSecretEnvName(name) && !allowed.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}
