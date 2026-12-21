import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface ShellResolveOptions {
  /** Explicit path from config; wins over everything else. */
  shellPath?: string;
  /** Defaults to `process.platform`. */
  platform?: string;
  /** Environment used for ProgramFiles, LOCALAPPDATA and PATH. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** File-existence check; injectable for tests. */
  exists?: (path: string) => boolean;
  /** PATH lookup (like `which`); injectable for tests. Returns an absolute path or undefined. */
  which?: (name: string) => string | undefined;
  /** Called when the choice is worth telling the user about (the POSIX `sh` fallback). */
  onWarn?: (message: string) => void;
}

export class ShellNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShellNotFoundError";
  }
}

const NOT_FOUND_WINDOWS =
  "No usable bash found. Install Git for Windows (https://git-scm.com/download/win) or set the shell path in the Karsa config. " +
  "The WSL launcher (C:\\Windows\\System32\\bash.exe) is not supported.";

/** Shown when no bash was found on a POSIX machine and the plain `sh` is used instead. */
export const SH_FALLBACK_WARNING =
  "bash was not found; the bash tool runs commands with /bin/sh (POSIX sh). Bash-only syntax such as [[ ]], arrays and `source` may fail. " +
  "Install bash or set the shell path in the Karsa config.";

/** True when `path` is the POSIX `sh` fallback rather than a bash. */
export function isShFallback(path: string): boolean {
  return /(^|[\\/])sh$/.test(path);
}

/** WSL launchers masquerade as bash.exe; they must never be picked. */
export function isWslLauncher(path: string): boolean {
  const p = path.replace(/\//g, "\\").toLowerCase();
  return p.includes("\\windowsapps\\") || /\\windows\\system32\\bash\.exe$/.test(p)
    || /\\windows\\sysnative\\bash\.exe$/.test(p);
}

function defaultWhich(
  env: Record<string, string | undefined>,
  platform: string,
  exists: (p: string) => boolean,
): (name: string) => string | undefined {
  return (name) => {
    const win = platform === "win32";
    const pathVar = win ? (env.Path ?? env.PATH ?? env.path) : env.PATH;
    if (!pathVar) return undefined;
    const sep = win ? ";" : ":";
    const exts = win
      ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];
    const join = win ? win32.join : posix.join;
    for (const dir of pathVar.split(sep)) {
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = join(dir.replace(/^"|"$/g, ""), name + ext);
        if (exists(candidate)) return candidate;
      }
    }
    return undefined;
  };
}

function windowsCandidates(
  env: Record<string, string | undefined>,
  exists: (p: string) => boolean,
  which: (name: string) => string | undefined,
): string[] {
  const out: string[] = [];
  const add = (root: string | undefined) => {
    if (root) out.push(win32.join(root, "Git", "bin", "bash.exe"));
  };
  add(env.ProgramFiles ?? env.PROGRAMFILES);
  add(env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"]);
  const local = env.LOCALAPPDATA ?? env.LocalAppData;
  if (local) out.push(win32.join(local, "Programs", "Git", "bin", "bash.exe"));

  // Derive from git.exe on PATH: <root>\cmd\git.exe, <root>\bin\git.exe, <root>\mingw64\bin\git.exe.
  const git = which("git.exe") ?? which("git");
  if (git) {
    let dir = win32.dirname(git);
    for (let i = 0; i < 3; i++) {
      out.push(win32.join(dir, "bin", "bash.exe"));
      const parent = win32.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return out;
}

/**
 * Finds the shell used by the bash tool. Throws `ShellNotFoundError` with an actionable
 * message when nothing usable exists. Exposed for the `doctor` command.
 */
export function resolveShell(options: ShellResolveOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? ((p: string) => existsSync(p));
  const which = options.which ?? defaultWhich(env, platform, exists);

  if (options.shellPath) {
    // A bare name (`zsh`, `bash`) is looked up on PATH, like a shell would; anything with a separator is a path.
    const bare = !/[\\/]/.test(options.shellPath);
    const resolved = bare ? which(options.shellPath) : options.shellPath;
    if (resolved === undefined) {
      throw new ShellNotFoundError(
        `Configured shell not found on PATH: ${options.shellPath}. Use a full path, install it, or remove the shell setting to auto-detect.`,
      );
    }
    if (platform === "win32" && isWslLauncher(resolved)) {
      throw new ShellNotFoundError(
        `Configured shell ${resolved} is a WSL launcher, not Git Bash. ${NOT_FOUND_WINDOWS}`,
      );
    }
    if (!exists(resolved)) {
      throw new ShellNotFoundError(
        `Configured shell not found: ${options.shellPath}. Fix the shell path in the Karsa config or remove it to auto-detect.`,
      );
    }
    return resolved;
  }

  if (platform === "win32") {
    for (const candidate of windowsCandidates(env, exists, which)) {
      if (!isWslLauncher(candidate) && exists(candidate)) return candidate;
    }
    throw new ShellNotFoundError(NOT_FOUND_WINDOWS);
  }

  if (exists("/bin/bash")) return "/bin/bash";
  const onPath = which("bash");
  if (onPath) return onPath;
  if (exists("/bin/sh")) {
    options.onWarn?.(SH_FALLBACK_WARNING);
    return "/bin/sh";
  }
  throw new ShellNotFoundError(
    "No shell found (looked for /bin/bash, bash on PATH, /bin/sh). Install bash or set the shell path in the Karsa config.",
  );
}

