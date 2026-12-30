import { describe, expect, test } from "bun:test";
import { isProtectedPath, isSecretPath } from "../../src/core/paths";

describe("isProtectedPath", () => {
  test("any .git segment is protected", () => {
    for (const p of [
      ".git", ".git/config", "./.git/hooks/pre-commit", "/repo/.git/config", "sub/.git/info/exclude",
      "C:\\repo\\.git\\config", ".GIT/config", ".git./config", ".git /config", "GIT~1/config", "x/modules/.git/HEAD",
    ]) {
      expect(isProtectedPath(p)).toBe(true);
    }
  });

  test("look-alikes are not protected", () => {
    for (const p of [
      "", "notes.txt", ".gitignore", ".gitattributes", ".github/workflows/ci.yml", "src/git/index.ts", "foo.git", "git/config",
      "my.git/config", "src/.gitkeep",
    ]) {
      expect(isProtectedPath(p)).toBe(false);
    }
  });

  test("extra segments from the caller count, case-insensitively", () => {
    expect(isProtectedPath("/home/u/.data/x.json", [".data"])).toBe(true);
    expect(isProtectedPath("proj/.DATA/x", [".data"])).toBe(true);
    expect(isProtectedPath("/home/u/.data/x.json")).toBe(false);
    expect(isProtectedPath("src/a.ts", [".data"])).toBe(false);
  });
});

/** Where other programs keep logins; the permission kernel knows the same ones (test/permissions/wasm-parity.test.ts). */
const LOGINS = [
  "/home/u/.claude/.credentials.json", "/home/u/.config/gh/hosts.yml", "/home/u/.codex/auth.json", "/home/u/.gemini/oauth_creds.json",
  "/home/u/.config/containers/auth.json", "/home/u/.config/gcloud/application_default_credentials.json", ".vault-token", ".my.cnf", "_netrc",
];

describe("wider secret files", () => {
  test.each([
    "prod.env", "production.env", ".env-production", ".env_local", ".envrc", ".pgpass", "terraform.tfvars", ".htpasswd",
    "terraform.tfstate", "terraform.tfstate.backup", "/home/u/.kube/config", "/home/u/.docker/config.json", ".aws/credentials",
    ...LOGINS,
  ])("%s is secret", (path) => {
    expect(isSecretPath(path)).toBe(true);
  });

  test.each([".env.example", ".env-sample", "example.env", "env.ts", "prod.env.dist", "sample.tfvars", "src/config", ".docker/daemon.json", "config.json", "hosts.yml", "ansible/hosts.yml", "src/auth.json"])(
    "%s stays readable",
    (path) => {
      expect(isSecretPath(path)).toBe(false);
    },
  );
});
