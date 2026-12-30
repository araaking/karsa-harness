import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionShell } from "../../src/cli/session/session-shell";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "karsa-shell-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the OS sandbox policy of a session", () => {
  test("hides the logins of common programs and the user's runtime folder", async () => {
    writeFileSync(join(dir, "bwrap"), "");
    chmodSync(join(dir, "bwrap"), 0o755);
    const userHome = join(dir, "home");
    const shell = createSessionShell({
      config: { bash: {}, sandbox: { mode: "require" }, memory: { provider: "none", settings: {} } } as never,
      cwd: join(dir, "proj"),
      home: join(dir, "karsa"),
      deps: { platform: "linux", env: { PATH: dir }, homedir: userHome } as never,
      onWarning: () => {},
    });
    try {
      const { sandbox } = shell.bash;
      const masked = sandbox && "policy" in sandbox ? sandbox.policy.masked : [];
      for (const path of [".ssh", ".aws", ".netrc", ".npmrc", ".git-credentials", ".config/gh", ".kube", ".docker/config.json", ".config/gcloud", ".claude/.credentials.json"]) {
        expect(masked).toContain(join(userHome, path));
      }
      expect(masked).toContain(join(dir, "karsa"));
      if (process.getuid) expect(masked).toContain(`/run/user/${process.getuid()}`);
      expect(masked).not.toContain(userHome);
    } finally {
      await shell.close();
    }
  });
});
