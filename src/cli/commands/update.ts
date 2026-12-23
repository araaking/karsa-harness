// `karsa update`: fast-forward pull this git clone and install dependencies when HEAD moved, or when
// an earlier install did not finish.

import { spawnSync } from "node:child_process";
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CliError, type CliDeps } from "../deps";
import { shimRefresh, startedWithLauncherFlags } from "../launcher";

const INSTALL_ARGS = ["install", "--production", "--frozen-lockfile"];
/** Inside `.git`, so it never makes the working tree dirty. */
const PENDING_INSTALL_MARKER = "karsa-install-pending";

export const UPDATE_HELP = `Usage: karsa update [options]

Updates a git-cloned Karsa Harness installation in place: checks for uncommitted edits,
runs \`git pull --ff-only\`, installs dependencies if new commits arrived or the last
install failed, and then rewrites the \`karsa\` launcher.

Options:
      --check    Fetch and check whether updates are available without pulling
  -h, --help     Show this help
`;

export interface CmdResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (cmd: string, args: string[], cwd: string) => CmdResult;

function defaultExec(cmd: string, args: string[], cwd: string): CmdResult {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

export function defaultRepoRoot(): string {
  return resolve(import.meta.dir, "..", "..", "..");
}

export async function runUpdate(opts: {
  repoRoot: string;
  checkOnly?: boolean;
  bunPath?: string;
  exec?: ExecFn;
  platform?: string;
  /** This process was started without the launcher's flags: repair it even with nothing new. */
  staleLauncher?: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}): Promise<number> {
  const exec = opts.exec ?? defaultExec;
  const { repoRoot } = opts;
  if (!existsSync(resolve(repoRoot, ".git"))) {
    throw new CliError(
      `Cannot auto-update: ${repoRoot} is not a git clone. Re-run the install script or update manually.`,
      1,
    );
  }

  const headBefore = exec("git", ["rev-parse", "--short", "HEAD"], repoRoot);
  if (headBefore.status !== 0) {
    throw new CliError(`git rev-parse failed: ${headBefore.stderr.trim() || "unknown error"}`, 1);
  }
  const before = headBefore.stdout.trim();

  if (opts.checkOnly) {
    const fetch = exec("git", ["fetch", "--quiet", "origin"], repoRoot);
    if (fetch.status !== 0) {
      throw new CliError(`git fetch failed: ${fetch.stderr.trim() || "unknown error"}`, 1);
    }
    const behind = exec("git", ["rev-list", "--count", "HEAD..@{u}"], repoRoot);
    const count = behind.status === 0 ? Number(behind.stdout.trim()) : Number.NaN;
    if (Number.isFinite(count)) {
      opts.stdout(
        count === 0
          ? `Already up to date (${before}).`
          : `${count} update commit${count === 1 ? "" : "s"} available. Run \`karsa update\` to apply.`,
      );
      return 0;
    }
    opts.stdout(`Current commit: ${before}. (No upstream branch configured to compare against.)`);
    return 0;
  }

  const dirty = exec("git", ["status", "--porcelain", "--untracked-files=no"], repoRoot);
  if (dirty.status !== 0) {
    throw new CliError(`git status failed: ${dirty.stderr.trim() || "unknown error"}`, 1);
  }
  if (dirty.stdout.trim() !== "") {
    const lines = dirty.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l !== "");
    const shown = lines.slice(0, 5).map((l) => `  ${l}`).join("\n");
    const more = lines.length > 5 ? `\n  ... and ${lines.length - 5} more` : "";
    throw new CliError(
      `Refusing to update: uncommitted changes in ${repoRoot}:\n${shown}${more}\nCommit or stash them first (e.g. \`git status -s\`), then re-run \`karsa update\`.`,
      1,
    );
  }

  // Only `main` is updated (K12): a pull here never lands on another branch or a detached HEAD.
  const branchRes = exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  if (branchRes.status !== 0) {
    throw new CliError(`git rev-parse failed: ${branchRes.stderr.trim() || "unknown error"}`, 1);
  }
  const branch = branchRes.stdout.trim();
  if (branch !== "main") {
    throw new CliError(
      `Refusing to update: currently on branch "${branch}" (not "main"). Switch to \`main\` first (\`git checkout main\`) and re-run \`karsa update\`.`,
      1,
    );
  }

  let pull = exec("git", ["pull", "--ff-only"], repoRoot);
  if (pull.status !== 0 && /no tracking information/i.test(pull.stderr)) {
    pull = exec("git", ["pull", "--ff-only", "origin", "main"], repoRoot);
  }
  if (pull.status !== 0) {
    throw new CliError(`git pull failed: ${pull.stderr.trim() || pull.stdout.trim() || "unknown error"}`, 1);
  }

  /** A failure is only said: the update itself is done. */
  const refreshLauncher = (): void => {
    const shim = shimRefresh(opts.platform ?? process.platform, repoRoot);
    const run = exec(shim.cmd, shim.args, repoRoot);
    if (run.status === 0) {
      if (run.stdout.trim() !== "") opts.stdout(run.stdout.trim());
      return;
    }
    const why = run.stderr.trim().split(/\r?\n/)[0];
    opts.stderr(`warning: the karsa launcher was not refreshed${why ? ` (${why})` : ""}. Run it yourself:\n  ${shim.manual}`);
  };

  const headAfter = exec("git", ["rev-parse", "--short", "HEAD"], repoRoot);
  const after = headAfter.status === 0 ? headAfter.stdout.trim() : before;
  // A linked worktree has a `.git` file, not a folder: no marker there, only the moved-HEAD check.
  const gitDir = resolve(repoRoot, ".git");
  const marker = statSync(gitDir).isDirectory() ? resolve(gitDir, PENDING_INSTALL_MARKER) : undefined;
  const pending = marker !== undefined && existsSync(marker);
  if (before === after && !pending) {
    opts.stdout(`Already up to date (${before}).`);
    if (opts.staleLauncher) refreshLauncher();
    return 0;
  }

  opts.stdout(before === after ? `The last dependency install did not finish (${before}).` : `Updated ${before} -> ${after}.`);
  const bunBin = opts.bunPath ?? (typeof Bun !== "undefined" ? process.execPath : "bun");
  opts.stdout(`Syncing dependencies (bun ${INSTALL_ARGS.join(" ")})...`);
  if (marker !== undefined) writeFileSync(marker, `${after}\n`);
  const install = exec(bunBin, INSTALL_ARGS, repoRoot);
  if (install.status !== 0) {
    opts.stderr(`error: bun install exited with ${install.status}: ${install.stderr.trim()}`);
    opts.stderr("Run `karsa update` again to retry.");
    return 1;
  }
  if (marker !== undefined) rmSync(marker, { force: true });
  refreshLauncher();
  opts.stdout(`To develop Karsa, run \`bun install\` in ${repoRoot} to get the dev dependencies.`);
  opts.stdout("Done. Restart any running `karsa chat` session to pick up the changes.");
  return 0;
}

export async function updateCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      check: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(UPDATE_HELP);
    return 0;
  }
  return runUpdate({
    repoRoot: defaultRepoRoot(),
    checkOnly: values.check === true,
    staleLauncher: !startedWithLauncherFlags(process.execArgv),
    stdout: (line) => void deps.stdout.write(`${line}\n`),
    stderr: (line) => void deps.stderr.write(`${line}\n`),
  });
}
