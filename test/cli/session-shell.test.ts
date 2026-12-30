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

function fakeBwrap(script: string): void {
  writeFileSync(join(dir, "bwrap"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, "bwrap"), 0o755);
}

const onPosix = test.skipIf(process.platform === "win32"); // the fake launcher is a shell script

describe("the OS sandbox policy of a session", () => {
  onPosix("a launcher that is installed but cannot start anything is not relied on", async () => {
    fakeBwrap('echo "bwrap: setting up uid map: Permission denied" >&2; exit 1');
    const open = (mode: string) => {
      const warnings: string[] = [];
      const shell = createSessionShell({
        config: { bash: {}, sandbox: { mode }, memory: { provider: "none", settings: {} } } as never,
        cwd: dir,
        home: join(dir, "karsa"),
        deps: { platform: "linux", env: { PATH: `${dir}:/usr/bin:/bin` }, homedir: dir } as never,
        onWarning: (m) => warnings.push(m),
      });
      return { shell, warnings };
    };
    const auto = open("auto");
    expect(auto.shell.bash.sandbox).toBeUndefined();
    expect(auto.warnings).toEqual([expect.stringContaining("Permission denied")]);
    const required = open("require");
    expect(required.shell.bash.sandbox).toEqual({ refused: expect.stringContaining("Permission denied") });
    await auto.shell.close();
    await required.shell.close();
  });

  onPosix("hides the logins of common programs and the user's runtime folder", async () => {
    fakeBwrap("exit 0");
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
