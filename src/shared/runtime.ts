// How this code is running: from the source tree, or inside a `bun build --compile` executable.

/** Whether this is the compiled executable, where the sources are virtual files that cannot be spawned. */
export function isCompiled(): boolean {
  return import.meta.dir.startsWith("/$bunfs/") || import.meta.dir.startsWith("B:\\~BUN");
}

/** First argument that makes the compiled executable act as grep's regular-expression process. */
export const GREP_REGEX_CHILD_ARG = "__grep-regex-child";

/**
 * Windows looks for a program that is named without a folder in the working directory first, before PATH.
 * Karsa starts `git` and others in the project's folder, so a `git.exe` or `git.cmd` in a repository would
 * run without any question. This variable, which Windows and Bun both know, takes that folder out. Called
 * once at start, before any program is started; child processes inherit it.
 */
export function ignoreProgramsInWorkingFolder(env: Record<string, string | undefined>, platform: string): void {
  if (platform === "win32") env.NoDefaultCurrentDirectoryInExePath ??= "1";
}
