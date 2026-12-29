import { afterEach, describe, expect, test } from "bun:test";
import { redactDeep, redactSecrets } from "../../src/core";
import { setComputeWasmEnabledForTest } from "../../src/shared/compute-wasm";

afterEach(() => {
  setComputeWasmEnabledForTest(true);
});

const j = (...parts: string[]): string => parts.join("");

describe("compute WASM parity: redactSecrets", () => {
  test("WASM matches pure-TS fallback identically across corpus, edge cases, and Unicode", () => {
    const cases = [
      "",
      "The quick brown fox jumps over the lazy dog.",
      j("key ", "AKIA", "IOSFODNN7EXAMPLE end"),
      j("sk-ant-", "api03-abcDEF123_456-ghiJKL789mnoPQR012stu"),
      j("ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"),
      j("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
      "-----BEGIN RSA PRIVATE KEY-----\nMIIabcSECRETBODY\n-----END RSA PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\ntruncated",
      "postgres://user:ab/Cd3fGh6jKl@db.test/x",
      "redis://:sup3rsecretpw@cache.test:6379/0",
      "a://u:12345/x@h a://u:123456/x@h a://u:${x}@h",
      "curl -u admin -u bob:secret https://x.test",
      "curl -u admin:hunter2pw https://x.test",
      "mysql -u root -pHunter2pwXyz db",
      "mysqldump -h db.test -u root -p'hunter2 pw;x' app > dump.sql",
      "Authorization: Bearer abcdefghijklmnop",
      "authorization: basic dXNlcjpwYXNzd29yZA==",
      "Basic information Basic abcdefgH Bearer abc1 Bearer auth",
      "Cookie: a=b; c=d\nSet-Cookie: sid=xyz\nnext",
      "X-Custom-Auth: Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z",
      'x-auth: [REDACTED] x-auth: "[REDACTED]"',
      String.raw`{\"password\":\"hunter2-prod\"}`,
      "db:\r\n  - smtp_pass: correct horse battery\r\n  password: string // comment",
      "https://api.x.test/v1?key=abcdefghijklmnop&token=[REDACTED]&sig=xyz123",
      j("xoxb-123456789012-", "abcdef- foo"),
      j("bot ", "MTA1", "Ab3dEf6hIj9kLm2nOp5q", ".GabcDe.", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb3dEf"),
      "bot 123456789:AAH-abcdefghijklmnopqrstuvwxyz012345678",
      j("twilio ", "S", "K0123456789abcdef0123456789abcdef"),
      j("value wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY end"),
      `blob ${"0123456789abcdef".repeat(4)} end`,
      "🚀 café password=hunter2 secret_key=abc123456789 🚀",
      "xoxb-1234567890- trailing-dash",
      "mysql -p".repeat(50),
      "a://:".repeat(50),
      "password: a ".repeat(50),
      j("key sk-", "proj-1234567 end"),
      j("key pk-", "proj-1234567 end"),
      j("key rk-", "proj-1234567 end"),
      j("key sk-", "proj-12 end"),
      j("key sk-", "proj-123 end"),
      `https://${"中".repeat(200)}:${"中".repeat(200)}@host.test/x`,
      `https://${"中".repeat(200)}:${"中".repeat(200)}/p@host.test/x`,
      `https://${"中".repeat(256)}:${"中".repeat(256)}@host.test/x`,
      `https://${"中".repeat(256)}:${"中".repeat(255)}/@host.test/x`,
      `https://${"中".repeat(257)}:${"中".repeat(256)}@host.test/x`,
      "password: one two\rfoo",
      "password: one two\r",
      "password: one two\r\nfoo",
    ];

    for (const input of cases) {
      setComputeWasmEnabledForTest(true);
      const wOnce = redactSecrets(input);
      const wTwice = redactSecrets(wOnce);

      setComputeWasmEnabledForTest(false);
      const tOnce = redactSecrets(input);
      const tTwice = redactSecrets(tOnce);

      expect(wOnce).toBe(tOnce);
      expect(wTwice).toBe(tTwice);
      expect(wTwice).toBe(wOnce);
    }
  });

  test("redactDeep matches TS fallback on structured objects", () => {
    const obj = {
      user: "alice",
      password: "secret",
      nested: { token: "t", note: "Bearer abcdefgh1234" },
      max_tokens: 1024,
    };
    setComputeWasmEnabledForTest(true);
    const w = redactDeep(obj);
    setComputeWasmEnabledForTest(false);
    const t = redactDeep(obj);
    expect(w).toEqual(t);
  });
});
