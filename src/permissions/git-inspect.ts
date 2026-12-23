// What the permission gate has to ask `git` about a repository before a git command is allowed without
// a prompt: can it run a program the repository itself chose, and does it track secret-looking files?
// Only reads: no command used here runs a hook, an fsmonitor, a filter or a diff driver.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isSecretPath } from "../core";
import { errorMessage } from "../shared/errors";

const TIMEOUT_MS = 3_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Config keys (lower case) whose value git runs, or that let a read command reach outside this repo's config. */
const EXECUTABLE_KEY =
  /^(?:core\.(?:hookspath|pager|sshcommand|editor|askpass|gitproxy|alternaterefscommand)|sequence\.editor|diff\.(?:external|submodule)|status\.submodulesummary|diff\..+\.(?:command|textconv)|filter\..+\.(?:clean|smudge|process)|gpg\.(?:.+\.)?(?:program|defaultkeycommand)|credential\.(?:.+\.)?helper|pager\..+|alias\..+|interactive\.difffilter|protocol\.(?:.+\.)?allow|remote\..+\.(?:uploadpack|receivepack|vcs))$/;
const BOOLEAN = /^(?:true|false|yes|no|on|off|1|0)?$/i;

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      "git",
      ["-C", cwd, "-c", "core.fsmonitor=false", ...args],
      {
        // Not the folder under inspection: Windows looks for `git.exe` in the working directory first.
        cwd: homedir(),
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => (err ? fail(new Error(stderr.trim() || err.message)) : done(stdout)),
    );
  });
}

/** The first risky entry of `git config --list -z --show-scope` output (`scope NUL key LF value NUL`). */
function riskyConfigKey(listing: string): string | undefined {
  const parts = listing.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    if (scope !== "local" && scope !== "worktree") continue;
    const entry = parts[i + 1] as string;
    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    if (EXECUTABLE_KEY.test(key)) return key;
    if (key === "core.fsmonitor" && nl !== -1 && !BOOLEAN.test(entry.slice(nl + 1))) return key;
  }
  return undefined;
}

/**
 * Why a git command in `cwd` cannot be trusted to run only the user's own programs, or undefined when
 * it can (no repository here, or nothing in it names a program). Any failure to find out counts as risky.
 */
export async function inspectRepoConfig(cwd: string): Promise<string | undefined> {
  if (!existsSync(cwd)) return undefined;
  try {
    try {
      await git(cwd, ["rev-parse", "--git-dir"]);
    } catch (e) {
      if (/not a git repository/i.test(errorMessage(e))) return undefined;
      throw e;
    }
    const key = riskyConfigKey(await git(cwd, ["config", "--list", "-z", "--show-scope"]));
    if (key !== undefined) return `the repository config sets ${key}`;
    const hook = (await git(cwd, ["rev-parse", "--git-path", "hooks/post-index-change"])).replace(/\r?\n$/, "");
    if (existsSync(resolve(cwd, hook))) return "the repository has a post-index-change hook";
    const index = await git(cwd, ["ls-files", "-s", "-z", "--", ":/"]);
    if (index.startsWith("160000 ") || index.includes("\x00160000 ")) return "the repository holds a submodule or nested repository";
    return undefined;
  } catch (e) {
    return `the repository could not be inspected (${errorMessage(e).split("\n")[0]})`;
  }
}

/** Is it certain that no tracked file of the repository around `cwd` looks like a secret? False when it cannot be told. */
export async function tracksNoSecrets(cwd: string): Promise<boolean> {
  try {
    const tracked = await git(cwd, ["ls-files", "-z", "--recurse-submodules", "--", ":/"]);
    return !tracked.split("\0").some((file) => isSecretPath(file));
  } catch {
    return false;
  }
}
