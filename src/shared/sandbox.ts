// Optional OS sandbox command wrapper (bubblewrap on Linux, Seatbelt on macOS).
// Builds argv and checks availability; the one thing it runs itself is the empty command of `probeSandbox`.

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export type SandboxKind = "bwrap" | "seatbelt";

export interface SandboxPolicy {
  /** Directories mounted writable (e.g. cwd, git common dir, extra_writable). */
  writable: readonly string[];
  /** Directories masked/hidden inside the sandbox (credential folders, harness home, memory home). */
  masked: readonly string[];
  /** When false, disables network namespace access (bwrap `--unshare-net` / Seatbelt deny network). */
  network: boolean;
  /** Writable folders that lie inside a masked one, opened again after the masks (a child's git worktree). */
  reopen?: readonly string[];
}

function findExecutable(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const SEATBELT_BIN = "/usr/bin/sandbox-exec";

function seatbeltCommand(): string {
  return existsSync(SEATBELT_BIN) ? SEATBELT_BIN : "sandbox-exec";
}

/** Detects whether a supported sandbox launcher exists for the platform and PATH. */
export function detectSandbox(platform: NodeJS.Platform, pathEnv = ""): SandboxKind | undefined {
  if (platform === "linux") {
    return findExecutable("bwrap", pathEnv) ? "bwrap" : undefined;
  }
  if (platform === "darwin") {
    return existsSync(SEATBELT_BIN) || findExecutable("sandbox-exec", pathEnv) ? "seatbelt" : undefined;
  }
  return undefined;
}

function escapeSeatbeltPath(path: string): string {
  return path.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildSeatbeltProfile(policy: SandboxPolicy): string {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (subpath "/dev"))',
  ];
  for (const dir of policy.writable) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltPath(dir)}"))`);
  }
  for (const dir of policy.masked) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSeatbeltPath(dir)}"))`);
  }
  // In Seatbelt the last matching rule wins.
  for (const dir of policy.reopen ?? []) {
    lines.push(`(allow file-read* file-write* (subpath "${escapeSeatbeltPath(dir)}"))`);
  }
  if (!policy.network) {
    lines.push("(deny network*)");
  }
  return lines.join("\n");
}

/** `path` resolved through links, or undefined when nothing is there: bwrap cannot mount over that. */
function existing(path: string): { path: string; isDirectory: boolean } | undefined {
  try {
    const real = realpathSync(path);
    return { path: real, isDirectory: statSync(real).isDirectory() };
  } catch {
    return undefined;
  }
}

/**
 * Wraps `argv` in the selected OS sandbox launcher.
 * - Linux (`bwrap`): read-only `/` bind (keeps system and user runtimes available), private `/tmp`,
 *   writable binds for `policy.writable`, empty masks over `policy.masked` (tmpfs for a folder,
 *   `/dev/null` for a file), optional `--unshare-net`, and its own PID namespace with
 *   `--die-with-parent`, so ending bwrap ends everything inside. Paths that do not exist are left out:
 *   the root is read-only, so bwrap cannot create a mount point there.
 * - macOS (`sandbox-exec`): generated Seatbelt profile enforcing write allow-list, masked denials,
 *   and optional network denial.
 */
export function wrapCommand(
  kind: SandboxKind,
  argv: readonly string[],
  policy: SandboxPolicy,
): string[] {
  if (argv.length === 0) throw new Error("wrapCommand requires at least one argv element");
  if (kind === "bwrap") {
    const out = [
      "bwrap",
      "--die-with-parent",
      "--new-session",
      "--unshare-pid",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
    ];
    if (!policy.network) out.push("--unshare-net");
    for (const dir of policy.writable) {
      // By the given path, not the resolved one: the command's cwd is spelled that way.
      if (existsSync(dir)) out.push("--bind", dir, dir);
    }
    for (const dir of policy.masked) {
      const at = existing(dir);
      if (!at) continue;
      if (at.isDirectory) out.push("--tmpfs", at.path);
      else out.push("--ro-bind", "/dev/null", at.path);
    }
    for (const dir of policy.reopen ?? []) out.push("--bind", dir, dir);
    out.push("--", ...argv);
    return out;
  }
  return [seatbeltCommand(), "-p", buildSeatbeltProfile(policy), "--", ...argv];
}

/**
 * Wraps `argv` so that it cannot reach the network and changes nothing else: what a network stop uses
 * when no sandbox is configured but a launcher is installed.
 */
export function isolateNetwork(kind: SandboxKind, argv: readonly string[]): string[] {
  if (kind === "bwrap") return ["bwrap", "--die-with-parent", "--unshare-net", "--dev-bind", "/", "/", "--", ...argv];
  return [seatbeltCommand(), "-p", "(version 1)\n(allow default)\n(deny network*)", "--", ...argv];
}

const probed = new Map<string, string | undefined>();

/**
 * Why an installed launcher cannot start anything here, or undefined when it can. A `bwrap` that is
 * there but may not make user namespaces (containers, AppArmor on newer Ubuntu) would fail every
 * command. Runs an empty command in the sandbox, once per process.
 */
export function probeSandbox(kind: SandboxKind, pathEnv = ""): string | undefined {
  const key = `${kind}\0${pathEnv}`;
  if (probed.has(key)) return probed.get(key);
  const [command, ...args] = wrapCommand(kind, ["/bin/sh", "-c", ":"], { writable: [], masked: [], network: false });
  const run = spawnSync(command!, args, { env: { PATH: pathEnv }, encoding: "utf8", timeout: 5_000 });
  const why =
    run.status === 0 ? undefined : (run.stderr?.trim().split("\n")[0] || run.error?.message || `it exited with ${run.status ?? run.signal}`);
  probed.set(key, why);
  return why;
}

export function sandboxInstallHint(platform: NodeJS.Platform): string {
  if (platform === "linux") return "Install bubblewrap (e.g. `sudo apt install bubblewrap` or `pacman -S bubblewrap`).";
  if (platform === "darwin") return "Expected `/usr/bin/sandbox-exec` on macOS.";
  return "OS sandbox is not supported on this platform.";
}
