// On a Mac without the Xcode Command Line Tools /usr/bin/git only opens a dialog that offers to install
// them. Checkpoints run git by themselves at every prompt (also in a conversation without tools), so they
// must not run that stand-in. Where the tools are installed nothing changes.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpointController } from "../../src/cli/session/session-checkpoints";
import { gitIsStandIn } from "../../src/cli/store/git-standin";

const only = (...paths: string[]) => (path: string) => paths.includes(path);
const mac = { platform: "darwin" };

describe("gitIsStandIn", () => {
  test("a Mac with no developer tools: the git in /usr/bin is the stand-in", () => {
    expect(gitIsStandIn({ PATH: "/usr/local/bin:/usr/bin:/bin" }, { ...mac, exists: only("/usr/bin/git") })).toBe(true);
    // With no PATH the system looks in /usr/bin anyway.
    expect(gitIsStandIn({}, { ...mac, exists: only("/usr/bin/git") })).toBe(true);
  });

  test.each([
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    // What `xcode-select -s` chose, wherever it is.
    "/var/db/xcode_select_link/usr/bin/git",
  ])("the tools are there (%s): /usr/bin/git runs the real git", (real) => {
    expect(gitIsStandIn({ PATH: "/usr/bin" }, { ...mac, exists: only("/usr/bin/git", real) })).toBe(false);
  });

  test("another git comes first on the PATH (Homebrew): that one runs", () => {
    const exists = only("/opt/homebrew/bin/git", "/usr/bin/git");
    expect(gitIsStandIn({ PATH: "/opt/homebrew/bin:/usr/bin" }, { ...mac, exists })).toBe(false);
  });

  test("no git at all, DEVELOPER_DIR set by the user, or not a Mac: left as it is", () => {
    expect(gitIsStandIn({ PATH: "/usr/bin" }, { ...mac, exists: () => false })).toBe(false);
    expect(gitIsStandIn({ PATH: "/usr/bin", DEVELOPER_DIR: "/opt/dev" }, { ...mac, exists: only("/usr/bin/git") })).toBe(false);
    expect(gitIsStandIn({ PATH: "/usr/bin" }, { platform: "linux", exists: only("/usr/bin/git") })).toBe(false);
  });
});

describe("checkpoints where git is only the stand-in", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "karsa-standin-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test.skipIf(process.platform === "win32")("warn once, never run git, and offer no checkpoints", async () => {
    const bin = join(dir, "bin");
    const cwd = join(dir, "project");
    const ran = join(dir, "git-ran");
    await mkdir(bin);
    await mkdir(cwd);
    await Bun.write(join(bin, "git"), `#!/bin/sh\necho "$@" >> '${ran}'\n`);
    await chmod(join(bin, "git"), 0o755);
    const warnings: string[] = [];
    const controller = createCheckpointController({
      home: join(dir, "home"),
      sessionId: "standin",
      cwd,
      env: { PATH: bin, HOME: dir },
      gitIsStandIn: () => true,
      onWarning: (m) => warnings.push(m),
    });
    await controller.onPromptStart();
    await controller.onTurnEnd();
    await controller.settle();
    expect(await controller.list()).toEqual([]);
    await expect(controller.undo()).rejects.toThrow("git is not installed");
    expect(existsSync(ran)).toBe(false);
    expect(warnings).toEqual([
      "workspace checkpoints are unavailable: git is not installed (macOS offers its developer tools instead)",
    ]);
  });
});
