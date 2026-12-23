// Optional OS sandbox command wrapper (bubblewrap on Linux, Seatbelt on macOS).
// Only builds argv and checks availability; never executes commands itself.

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export type SandboxKind = "bwrap" | "seatbelt";

export interface SandboxPolicy {
  /** Directories mounted writable (e.g. cwd, git common dir, extra_writable). */
  writable: readonly string[];
  /** Directories masked/hidden inside the sandbox (credential folders, harness home, memory home). */
  masked: readonly string[];
  /** When false, disables network namespace access (bwrap `--unshare-net` / Seatbelt deny network). */
  network: boolean;
}

function findExecutable(name: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Detects whether a supported sandbox launcher exists for the platform and PATH. */
export function detectSandbox(platform: NodeJS.Platform, pathEnv = ""): SandboxKind | undefined {
  if (platform === "linux") {
    return findExecutable("bwrap", pathEnv) ? "bwrap" : undefined;
  }
  if (platform === "darwin") {
    return existsSync("/usr/bin/sandbox-exec") || findExecutable("sandbox-exec", pathEnv) ? "seatbelt" : undefined;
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
  if (!policy.network) {
    lines.push("(deny network*)");
  }
  return lines.join("\n");
}

/**
 * Wraps `argv` in the selected OS sandbox launcher.
 * - Linux (`bwrap`): read-only `/` bind (keeps system and user runtimes available), private `/tmp`,
 *   writable binds for `policy.writable`, empty tmpfs masks over existing `policy.masked` folders,
 *   optional `--unshare-net`, and `--die-with-parent`.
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
      out.push("--bind", dir, dir);
    }
    for (const dir of policy.masked) {
      // Mask directories with empty tmpfs; files with /dev/null when they exist.
      out.push("--tmpfs", dir);
    }
    out.push("--", ...argv);
    return out;
  }
  return ["sandbox-exec", "-p", buildSeatbeltProfile(policy), "--", ...argv];
}

export function sandboxInstallHint(platform: NodeJS.Platform): string {
  if (platform === "linux") return "Install bubblewrap (e.g. `sudo apt install bubblewrap` or `pacman -S bubblewrap`).";
  if (platform === "darwin") return "Expected `/usr/bin/sandbox-exec` on macOS.";
  return "OS sandbox is not supported on this platform.";
}
