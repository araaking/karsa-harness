// How `karsa` must be started, and the command that rewrites its launcher. `main.ts` imports this:
// keep it free of project imports.

/** Bun reads `bunfig.toml` and `.env` of the current folder unless it got both flags. */
export function startedWithLauncherFlags(execArgv: readonly string[]): boolean {
  return execArgv.includes("--no-env-file") && execArgv.some((a) => a.startsWith("--config="));
}

export interface ShimRefresh {
  /** Run in the checkout's folder. */
  cmd: string;
  args: string[];
  /** The same for a person to paste, from any folder. */
  manual: string;
}

export function shimRefresh(platform: string, repoRoot: string): ShimRefresh {
  if (platform === "win32") {
    const flags = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"];
    return {
      cmd: "powershell",
      args: [...flags, "scripts\\install.ps1", "-ShimOnly"],
      manual: `powershell ${flags.join(" ")} "${repoRoot}\\scripts\\install.ps1" -ShimOnly`,
    };
  }
  const script = `${repoRoot}/scripts/install.sh`.replaceAll("'", "'\\''");
  return { cmd: "sh", args: ["scripts/install.sh", "--shim-only"], manual: `sh '${script}' --shim-only` };
}
