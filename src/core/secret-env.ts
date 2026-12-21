// One shared notion of "this environment variable looks like a secret", used for every child
// process Karsa starts (the bash tool, `verify`, MCP servers, the memory CLI). Pure functions over
// an env record that the caller passes in: core never reads the process environment itself.

/**
 * Substring match for names that nearly always hold a secret. `AUTH` is matched as a whole
 * `_`/`-`/`.`-delimited word instead (`AUTH_HEADER`, `HTTP_AUTH`, `AUTHORIZATION`) so that
 * `GIT_AUTHOR_NAME` and `XAUTHORITY` keep working; `_PASS`, `_PAT`, `_SK` and `DSN` must end a word
 * (`PATH` and `_PASSTHROUGH` are not secrets).
 */
const SECRET_SUBSTRING = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|COOKIE|DATABASE_URL|PRIVATE|PWD|WEBHOOK|CONNECTION_?STRING/i;
const SECRET_AUTH_WORD = /(?:^|[^A-Za-z0-9])AUTH(?:ORIZATION)?(?:[^A-Za-z0-9]|$)/i;
const SECRET_SUFFIX_WORD = /(?:_(?:PASS|PAT|SK)|DSN)(?![A-Za-z])/i;
/** Database and broker addresses, which by convention carry the password. */
const SECRET_URL_NAME =
  /(?:DATABASE|DB|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|MONGO(?:DB)?|REDIS|AMQP|RABBITMQ|KAFKA|BROKER|ELASTICSEARCH)_?(?:URL|URI)(?![A-Za-z])/i;

/** Names that look secret but hold a folder, or only point at a local socket/agent (hiding it breaks `git` over ssh). */
const NOT_SECRET: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK", "PWD", "OLDPWD"]);

const URL_NAME = /(?:^|_)UR[LI]$/i;
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s?#@:]*:[^/\s?#@]*@/i;

/** Names holding a secret by convention. */
export const SECRET_ENV_NAME: RegExp = new RegExp(
  [SECRET_SUBSTRING, SECRET_AUTH_WORD, SECRET_SUFFIX_WORD, SECRET_URL_NAME].map((r) => r.source).join("|"),
  "i",
);

export function isSecretEnvName(name: string): boolean {
  return !NOT_SECRET.has(name.toUpperCase()) && SECRET_ENV_NAME.test(name);
}

/**
 * A copy of `base` without undefined values and without secret-looking variables (by name, or a
 * `*_URL`/`*_URI` whose value carries a password), except those named in `passthrough` (compared
 * case-insensitively).
 */
export function filterSecretEnv(
  base: Readonly<Record<string, string | undefined>>,
  passthrough: readonly string[] = [],
): Record<string, string> {
  const allowed = new Set(passthrough.map((n) => n.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    const secret = isSecretEnvName(name) || (URL_NAME.test(name) && URL_WITH_PASSWORD.test(value));
    if (secret && !allowed.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}
