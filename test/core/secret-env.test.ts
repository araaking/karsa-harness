import { describe, expect, test } from "bun:test";
import { filterSecretEnv, isSecretEnvName, SECRET_ENV_NAME } from "../../src/core/secret-env";

describe("isSecretEnvName", () => {
  test("names that hold secrets are recognised", () => {
    for (const n of [
      "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL", "PASSWD", "DB_PASSWORD",
      "AUTH_HEADER", "HTTP_AUTH", "AUTHORIZATION", "COOKIE_JAR", "SESSION_COOKIE", "GOOGLE_CREDENTIALS",
      "SSL_PRIVATE_KEY", "PRIVATE_THING", "my_key", "Token2",
    ]) {
      expect(isSecretEnvName(n)).toBe(true);
      expect(SECRET_ENV_NAME.test(n)).toBe(true);
    }
  });

  test("ordinary names pass, including AUTH look-alikes", () => {
    for (const n of [
      "PATH", "HOME", "USERPROFILE", "SystemRoot", "LANG", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "XAUTHORITY",
      "SSH_AUTH_SOCK", "TERM", "EDITOR", "INGATAN_HOME",
    ]) {
      expect(isSecretEnvName(n)).toBe(false);
    }
  });
});

describe("filterSecretEnv", () => {
  test("drops secrets and undefined values, keeps the rest", () => {
    const out = filterSecretEnv({
      PATH: "/bin", HOME: "/h", DATABASE_URL: "postgres://x", PASSWD: "p", AUTH_HEADER: "Bearer x", COOKIE_JAR: "c", GONE: undefined,
    });
    expect(out).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  test("passthrough is case-insensitive", () => {
    const out = filterSecretEnv({ My_Token: "keep", OTHER_TOKEN: "drop" }, ["MY_TOKEN"]);
    expect(out).toEqual({ My_Token: "keep" });
  });

  test("returns a copy", () => {
    const base = { A: "1" };
    const out = filterSecretEnv(base);
    out.B = "2";
    expect(base).toEqual({ A: "1" });
  });
});
