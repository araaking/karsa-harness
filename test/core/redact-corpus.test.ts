import { describe, expect, test } from "bun:test";
import { REDACTED, redactDeep, redactSecrets } from "../../src/core";

// Fixtures are assembled at runtime so secret scanners do not flag fake keys in the source.
const j = (...parts: string[]): string => parts.join("");

/** Each shape: a text containing a fake secret and the fragment that must not survive redaction. */
const SHAPES: Array<{ name: string; text: string; secret: string }> = [
  // --- existing shapes (must keep working) ---
  { name: "AWS access key id", text: j("key ", "AKIA", "IOSFODNN7EXAMPLE end"), secret: j("AKIA", "IOSFODNN7EXAMPLE") },
  { name: "Anthropic key", text: j("sk-ant-", "api03-abcDEF123_456-ghiJKL789mnoPQR012stu"), secret: "abcDEF123_456-ghiJKL789mnoPQR012stu" },
  { name: "OpenAI project key", text: j("sk-", "proj-abcDEF123_456-ghiJKL789mnoPQR012stuVWX"), secret: "abcDEF123_456-ghiJKL789mnoPQR012stuVWX" },
  { name: "GitHub token", text: j("ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"), secret: "abcdefghijklmnopqrstuvwxyz0123456789" },
  { name: "JWT", text: j("eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"), secret: "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U" },
  { name: "PEM block", text: "-----BEGIN RSA PRIVATE KEY-----\nMIIabcSECRETBODY\n-----END RSA PRIVATE KEY-----", secret: "MIIabcSECRETBODY" },
  { name: "URL credentials", text: "postgres://admin:hunter2pw@db.example.com:5432/x", secret: "hunter2pw" },
  // --- BUG-34 new shapes ---
  { name: "Google ya29 access token", text: "token ya29.a0AfH6SMBx1234567890abcdefghijklmnop", secret: "a0AfH6SMBx1234567890abcdefghijklmnop" },
  { name: "GitLab PAT", text: j("clone with glpat", "-abcdefghij0123456789 now"), secret: "abcdefghij0123456789" },
  { name: "Stripe live secret", text: j("sk", "_live_abcdefghijklmnopqrstuvwx"), secret: "abcdefghijklmnopqrstuvwx" },
  { name: "Stripe restricted live", text: j("rk", "_live_abcdefghijklmnopqrstuvwx"), secret: "abcdefghijklmnopqrstuvwx" },
  { name: "npm token", text: j("//registry.npmjs.org/:_authToken=", "npm_", "abcdefghijklmnopqrstuvwxyz0123456789"), secret: "abcdefghijklmnopqrstuvwxyz0123456789" },
  { name: "npm token bare", text: j("npm_", "abcdefghijklmnopqrstuvwxyz0123456789"), secret: "abcdefghijklmnopqrstuvwxyz0123456789" },
  { name: "SendGrid key", text: j("SG", ".abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"), secret: "abcdefghijklmnopqrstuv" },
  { name: "Slack webhook URL", text: j("post to https://hooks.slack", ".com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX done"), secret: "XXXXXXXXXXXXXXXXXXXXXXXX" },
  { name: "Telegram bot token", text: "bot 123456789:AAH-abcdefghijklmnopqrstuvwxyz012345678", secret: "abcdefghijklmnopqrstuvwxyz012345678" },
  { name: "Telegram bot token in URL", text: "https://api.telegram.org/bot123456789:AAHdefghijklmnopqrstuvwxyz0123456789/getMe", secret: "AAHdefghijklmnopqrstuvwxyz0123456789" },
  { name: "Authorization: token", text: "Authorization: token abcdef1234567890abcdef", secret: "abcdef1234567890abcdef" },
  { name: "Authorization: Basic", text: "Authorization: Basic dXNlcjpwYXNzd29yZA==", secret: "dXNlcjpwYXNzd29yZA==" },
  { name: "Authorization: Bearer in curl -H", text: "curl -H 'Authorization: Bearer abcdefghijklmnop' https://x.test", secret: "abcdefghijklmnop" },
  { name: "Cookie header", text: "Cookie: session=abcdef1234567890abcdef; csrf=zzzzzzzzzzzzzzzz\nnext line", secret: "abcdef1234567890abcdef" },
  { name: "Set-Cookie header", text: "Set-Cookie: sid=abcdef1234567890abcdef; HttpOnly", secret: "abcdef1234567890abcdef" },
  { name: "curl -u user:pass", text: "curl -u admin:hunter2pw https://x.test", secret: "hunter2pw" },
  { name: "curl --user", text: "curl --user admin:hunter2pw https://x.test", secret: "hunter2pw" },
  { name: "DB_PASS env", text: "DB_PASS=hunter2pw", secret: "hunter2pw" },
  { name: "lowercase *_pass", text: "mysql_pass: hunter2pw", secret: "hunter2pw" },
  { name: "PASSPHRASE env", text: "PASSPHRASE=hunter2pw run", secret: "hunter2pw" },
  { name: "Azure AccountKey", text: "DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg==;EndpointSuffix=core.windows.net", secret: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
  { name: "URL ?key=", text: "https://api.x.test/v1?key=abcdefghijklmnop&x=1", secret: "abcdefghijklmnop" },
  { name: "URL &key=", text: "https://api.x.test/v1?a=1&key=abcdefghijklmnop", secret: "abcdefghijklmnop" },
  { name: "URL access_token=", text: "https://api.x.test/v1?access_token=abcdefghijklmnop&x=1", secret: "abcdefghijklmnop" },
  { name: "URL signature", text: "https://b.s3.amazonaws.com/k?X-Amz-Signature=abcdef0123456789abcd&x=1", secret: "abcdef0123456789abcd" },
  // --- BUG-30 JSON-shaped ---
  { name: "JSON password", text: '{"db": {"password": "hunter2-prod", "host": "x"}}', secret: "hunter2-prod" },
  { name: "JSON api_key", text: '{ "api_key": "abcd1234efgh5678" }', secret: "abcd1234efgh5678" },
  { name: "quoted env password with spaces", text: 'DATABASE_PASSWORD="s3cr3t pass"', secret: "s3cr3t pass" },
  { name: "double-escaped JSON password", text: String.raw`{\"password\":\"hunter2-prod\"}`, secret: "hunter2-prod" },
  // --- BUG-54 (F0-09): shapes that still leaked after BUG-34 ---
  { name: "Twilio API key SK + 32 hex", text: j("twilio key ", "S", "K0123456789abcdef0123456789abcdef", " end"), secret: "0123456789abcdef0123456789abcdef" },
  { name: "Discord bot token", text: j("bot ", "MTA1", "Ab3dEf6hIj9kLm2nOp5q", ".GabcDe.", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb3dEf"), secret: "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb3dEf" },
  { name: "custom X-…-Auth header", text: "X-Custom-Auth: Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z", secret: "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z" },
  { name: "custom X-…-Auth header with a scheme", text: "curl -H 'X-Auth: Token Ab3dEf6hIj9k' https://x.test", secret: "Ab3dEf6hIj9k" },
  { name: "custom X-…-Auth header in JSON", text: '{"x-gateway-auth": "Ab3dEf6hIj9kLm2n"}', secret: "Ab3dEf6hIj9kLm2n" },
  { name: "mysql -pSECRET", text: "mysql -u root -pHunter2pwXyz db", secret: "Hunter2pwXyz" },
  { name: "mysqldump -p'SECRET'", text: "mysqldump -h db.test -u root -p'hunter2 pw;x' app > dump.sql", secret: "hunter2 pw;x" },
  { name: "mariadb -pSECRET after a quoted query", text: 'mariadb -e "select 1; select 2" -pHunter2pwXyz', secret: "Hunter2pwXyz" },
  { name: "URL password containing a slash", text: "postgres://user:ab/Cd3fGh6jKl@db.test/x", secret: "Cd3fGh6jKl" },
  { name: "URL password with an empty user (redis)", text: "redis://:sup3rsecretpw@cache.test:6379/0", secret: "sup3rsecretpw" },
  { name: "URL password with an empty user (amqp)", text: "AMQP at amqp://:hunter2pw@mq.test/vhost", secret: "hunter2pw" },
  { name: "URL password with an empty user and a slash", text: "postgres://:ab/Cd3fGh6jKl@db.test/x", secret: "Cd3fGh6jKl" },
  { name: "short Bearer token", text: "Bearer abc123", secret: "abc123" },
  { name: "unquoted password with spaces", text: "password: correct horse battery", secret: "horse battery" },
  { name: "unquoted passphrase with spaces in YAML", text: "db:\n  - smtp_pass: correct horse battery\n  host: x", secret: "horse battery" },
  { name: "bare AWS secret access key", text: j("value wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY end"), secret: "K7MDENG" },
  { name: "bare AWS secret in quotes", text: j('["', "je7MtGbClwBF/2Zp9Utk/h3yCo8n", "vbEXAMPLEKEY", '"]'), secret: "h3yCo8n" },
];

describe("redactSecrets corpus: every secret shape is masked", () => {
  for (const s of SHAPES) {
    test(s.name, () => {
      const out = redactSecrets(s.text);
      expect(out).not.toContain(s.secret);
      expect(out).toContain(REDACTED);
    });
  }

  test("is idempotent", () => {
    for (const s of SHAPES) {
      const once = redactSecrets(s.text);
      expect(redactSecrets(once)).toBe(once);
    }
  });

  test("keeps surrounding structure for the new shapes (only the secret is replaced)", () => {
    expect(redactSecrets("a https://api.x.test/v1?key=abcdefghijklmnop&x=1 b")).toBe(`a https://api.x.test/v1?key=${REDACTED}&x=1 b`);
    expect(redactSecrets("curl -u admin:hunter2pw https://x.test")).toBe(`curl -u ${REDACTED} https://x.test`);
    expect(redactSecrets("Cookie: a=b; c=d\nnext line")).toBe(`Cookie: ${REDACTED}\nnext line`);
  });

  test("keeps surrounding structure for the BUG-54 shapes", () => {
    expect(redactSecrets("mysql -u root -pHunter2pwXyz db")).toBe(`mysql -u root -p${REDACTED} db`);
    expect(redactSecrets("postgres://user:ab/cd@db.test/x")).toBe(`postgres://${REDACTED}@db.test/x`);
    expect(redactSecrets("redis://:sup3rsecretpw@cache.test:6379/0")).toBe(`redis://${REDACTED}@cache.test:6379/0`);
    expect(redactSecrets("db:\r\n  password: correct horse battery  # prod\r\n  host: x")).toBe(`db:\r\n  password: ${REDACTED}  # prod\r\n  host: x`);
    // A variable in front of a command is not a phrase: the command stays.
    expect(redactSecrets("DB_PASSWORD=hunter2pw node server.js")).toBe(`DB_PASSWORD=${REDACTED} node server.js`);
    // Nor is a type with a comment behind it.
    expect(redactSecrets("  password: string // the account password")).toBe(`  password: ${REDACTED} // the account password`);
    // Only password-like names take a whole phrase.
    expect(redactSecrets("api_token: abc123 expires soon")).toBe(`api_token: ${REDACTED} expires soon`);
  });

  test("masks a secret-named X-…-Auth key of a structured value", () => {
    expect(redactDeep({ "X-Custom-Auth": "abc" })).toEqual({ "X-Custom-Auth": REDACTED });
  });
});

describe("redactSecrets corpus: ordinary text and code identifiers are not masked", () => {
  const clean = [
    "The quick brown fox jumps over the lazy dog.",
    "git commit 5000c1a1234567890abcdef1234567890abcdef0 fixed the bug", // 40-hex git hash
    "see ya29.short and glpat-abc and npm_config_registry and npm_package_version",
    "SG.x.y and sk_live_ and rk_live_short and risk_live_abcdefghijklmnopqrst",
    "the time is 12:30:45 and the ratio is 16:9 and 1234567890:short",
    "curl -u admin https://x.test and docker run -u root image",
    "git push -u origin main",
    "Basic information about the project and Basic configuration",
    "max_tokens: 4096 and tokens: 12 and the tokens used",
    "https://example.test/path?page=2&sort=asc&q=keyword",
    "const keyboard = monkey; const tokenizer = new Tokenizer();",
    "the Cookie banner and a cookie jar and Authorization of the plan",
    "import { Client } from '@modelcontextprotocol/client'; password-less login",
    "pass: 12 fail: 0 and bypass=true",
    "PWD=/home/user is the cwd",
    // BUG-54 (F0-09): near misses of the new shapes
    "SKU 0123456789abcdef and SK1234 and DESK0123456789abcdef0123456789abcdef",
    "OrganizationMembershipSvc.create.validateAllPermissionsBeforeSaving",
    "x-author: Jane Doe, X-Auth-Method: basic, OAuth: enabled, the x-auth header",
    "mysql -u root -p app and mysql -h db -P 3306 --protocol=tcp",
    "mysql app < dump.sql && mkdir -pv out; mysqld_safe -pid",
    "http://localhost:4873/@types/node and http://[::1]:5173/@vite/client",
    "docker://registry.test:5000/img@sha256:abc and https://x.test:443/users/@me",
    "const url = `http://localhost:${port}/@fs/src`;",
    "Bearer of bad news, Bearer auth, Bearer token",
    "redis://:6379/0, tcp://:9090/metrics, http://:8080/@vite/client and amqp://:@mq.test",
    "listen on redis://:6379 then mail ops@example.test",
    "sha1 DA39A3EE5E6B4B0D3255bfef95601890afd80709 done", // 40 hex, mixed case
    "open src/components/UserProfile/Avatar2/index now", // 40 characters
    "open app/Http/Controllers/Api/V2/UserControl1 now", // 40 characters
    "call getHttp2ServerConnectionTimeoutInMillise first", // 40 characters
    "see /usr/lib/X11/Ab3/Cd5/Ef7/Gh9/Jk2/Lm4/Np6 then",
    "base64 aGVsbG8gd29ybGQ= and digest 2jmj7l5rSw0yVb/vlWAYkK/YBwk=",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  ];
  for (const text of clean) {
    test(text.slice(0, 48), () => {
      expect(redactSecrets(text)).toBe(text);
    });
  }
});

describe("redactSecrets performance (BUG-33: linear time)", () => {
  const rnd = (bytes: number, enc: "base64" | "base64url" | "hex"): string =>
    Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(enc);
  const N = 100_000;
  const inputs: Record<string, () => string> = {
    "long run + token": () => "a".repeat(N) + "token",
    "token_ repeated": () => "token_".repeat(N / 6),
    "a_token= chain": () => "a_token=".repeat(N / 8),
    "KEY= chain": () => "KEY=".repeat(N / 4),
    "api_key: chain": () => "api_key: ".repeat(N / 9),
    "base64url run": () => rnd((N * 3) / 4, "base64url"),
    "base64 run": () => rnd((N * 3) / 4, "base64"),
    "hex run": () => rnd(N / 2, "hex"),
    "eyJ- chain": () => "eyJ-".repeat(N / 4),
    "eyJ. chain": () => "eyJa.".repeat(N / 5),
    "scheme dots": () => "a.".repeat(N / 2),
    "scheme:// chain": () => "a://".repeat(N / 4),
    "BEGIN chain": () => "-----BEGIN X-----".repeat(N / 17),
    "BEGIN unterminated": () => "-----BEGIN PRIVATE KEY-----" + "A".repeat(N),
    "Bearer chain": () => "Bearer ".repeat(N / 7),
    "quote chain": () => 'password="'.repeat(N / 10),
    "mixed quotes": () => "token=\"'".repeat(N / 8),
    "spaces": () => "password" + " ".repeat(N),
    "digits colon": () => "1234567890:".repeat(N / 11),
    "?key= chain": () => "?key=".repeat(N / 5),
    "curl chain": () => "curl -x ".repeat(N / 8),
    "Cookie: chain": () => "Cookie: ".repeat(N / 8),
    "dashes": () => "-".repeat(N),
    "slash run": () => "/".repeat(N),
    "SK chain": () => "SK0123456789abcdef".repeat(N / 18),
    "discord-like chain": () => "M.AbCd12.".repeat(N / 9),
    "discord-like dots": () => `M${"a".repeat(23)}.GabcDe.`.repeat(N / 32),
    "x- chain": () => "x-".repeat(N / 2),
    "X-Auth: chain": () => "x-auth: ".repeat(N / 8),
    "mysql chain": () => "mysql ".repeat(N / 6),
    "mysql quote chain": () => 'mysql "'.repeat(N / 7),
    "mysql -p chain": () => "mysql -p".repeat(N / 8),
    "mysql empty quotes": () => 'mysql ""'.repeat(N / 8),
    "url with slash password chain": () => "a://u:a/".repeat(N / 8),
    "url slash password run": () => "a://u:" + "/a".repeat(N / 2),
    "url empty user chain": () => "a://:".repeat(N / 5),
    "url empty user slash chain": () => "a://:a/".repeat(N / 7),
    "url empty user run": () => "a://:" + "a".repeat(N),
    "40-character blobs": () => `${rnd(30, "base64")} `.repeat(N / 41),
    "password words": () => "password: " + "a ".repeat(N / 2),
    "password lines": () => "password: a b\n".repeat(N / 14),
    "password chain on one line": () => "password: a ".repeat(N / 12),
    "indented password": () => `${" ".repeat(40)}password: a b\n`.repeat(N / 54),
  };
  for (const [name, make] of Object.entries(inputs)) {
    test(`${name}: 100 KB redacts in < 100 ms`, () => {
      const input = make();
      expect(input.length).toBeGreaterThanOrEqual(N * 0.9);
      redactSecrets(input.slice(0, 2000)); // warm up
      const t0 = performance.now();
      redactSecrets(input);
      const dt = performance.now() - t0;
      expect(dt).toBeLessThan(100);
    });
  }
  test("the two audit inputs: 200 KB run + token, 20k token_ repeats", () => {
    for (const input of ["a".repeat(200_000) + "token", "token_".repeat(20_000)]) {
      const t0 = performance.now();
      redactSecrets(input);
      expect(performance.now() - t0).toBeLessThan(100);
    }
  });
});

describe("redactDeep", () => {
  test("masks strings anywhere and the values of secret-named keys", () => {
    const value = {
      user: "bob",
      password: "hunter2-prod",
      nested: { api_key: "k", list: ["ok", j("ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"), { token: "t" }] },
      headers: { Authorization: "Bearer zzzzzzzz1234", Cookie: "a=b", "x-api-key": "abc" },
      count: 3,
      flag: true,
      nothing: null,
    };
    const out = redactDeep(value);
    expect(out).toEqual({
      user: "bob",
      password: REDACTED,
      nested: { api_key: REDACTED, list: ["ok", REDACTED, { token: REDACTED }] },
      headers: { Authorization: REDACTED, Cookie: REDACTED, "x-api-key": REDACTED },
      count: 3,
      flag: true,
      nothing: null,
    });
    expect(value.password).toBe("hunter2-prod"); // input is not mutated
  });

  test("keys that merely mention tokens (counts, limits) are not masked", () => {
    expect(redactDeep({ max_tokens: 4096, tokens: "12", note: "hello" })).toEqual({ max_tokens: 4096, tokens: "12", note: "hello" });
  });

  test("an object under a secret-named key is masked as a whole", () => {
    expect(redactDeep({ credentials: { user: "bob", pass: "x" } })).toEqual({ credentials: { user: REDACTED, pass: REDACTED } });
  });

  test("does not recurse forever on cycles", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    expect(() => redactDeep(a)).not.toThrow();
  });
});
