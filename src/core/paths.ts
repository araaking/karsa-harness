export { realExistingSync } from "../shared/real-path";

/** Names with one of these parts are samples to copy, not secrets. */
const SAMPLE_NAME = /(?:^|[._-])(?:example|sample|template|dist)(?=$|[._-])/;

// Both lists, and the rest of `isSecretPath`, are repeated in blood/karsa_perms/paths.blood.
const SECRET_NAMES: ReadonlySet<string> = new Set([
  ".npmrc", ".netrc", "_netrc", ".pypirc", ".git-credentials", ".pgpass", ".my.cnf", ".htpasswd", ".vault-token", "credentials",
  ".credentials.json", "oauth_creds.json", "application_default_credentials.json",
]);
/** Logins whose name alone says too little: `<folder>/<name>`. */
const SECRET_IN_FOLDER: ReadonlySet<string> = new Set([
  ".kube/config", ".docker/config.json", "containers/auth.json", "gh/hosts.yml", ".codex/auth.json",
]);

/**
 * Secret-looking files, by base name (case-insensitive; a few well-known ones by folder too). Shared
 * between `tools` and `permissions` so directory search (`grep`) and single-file `read` enforce the
 * exact same boundary.
 */
export function isSecretPath(p: string): boolean {
  const segments = p.toLowerCase().split(/[\\/]/);
  const base = segments.pop() ?? "";
  if (base === "") return false;
  if (base === ".env" || base === ".envrc") return true;
  if (/^\.env[._-]/.test(base) || /\.(env|tfvars|tfstate|tfstate\.backup)$/.test(base)) return !SAMPLE_NAME.test(base);
  if (/\.(pem|key|p12|pfx|jks|keystore|secret)$/.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(base)) return true;
  if (SECRET_NAMES.has(base)) return true;
  const folder = segments.pop() ?? "";
  if (SECRET_IN_FOLDER.has(`${folder}/${base}`)) return true;
  return base.startsWith("credentials.") || base.startsWith("secrets.");
}

/** Lowercased, trailing dots/spaces removed (Windows ignores them), to compare one path segment. */
export function segmentKey(seg: string): string {
  return seg.replace(/[. ]+$/, "").toLowerCase();
}

/**
 * Targets that must never ride on a session grant, an "always in this folder" rule or `--allow-all`
 * (they stay one-by-one prompts; only an explicit config rule can allow them): any `.git` path
 * segment (hooks and repo config run code), plus any segment the caller adds in `extraSegments`
 * (the caller owns the name of its own data folder). Windows spellings count too: case, trailing
 * dots/spaces and the `GIT~1` short name.
 */
export function isProtectedPath(p: string, extraSegments: readonly string[] = []): boolean {
  const extras = new Set(extraSegments.map(segmentKey));
  for (const seg of p.split(/[\\/]/)) {
    const key = segmentKey(seg);
    if (key === "") continue;
    if (key === ".git" || /^git~\d+$/.test(key) || extras.has(key)) return true;
  }
  return false;
}
