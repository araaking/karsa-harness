// How this code is running: from the source tree, or inside a `bun build --compile` executable.

/** Whether this is the compiled executable, where the sources are virtual files that cannot be spawned. */
export function isCompiled(): boolean {
  return import.meta.dir.startsWith("/$bunfs/") || import.meta.dir.startsWith("B:\\~BUN");
}

/** First argument that makes the compiled executable act as grep's regular-expression process. */
export const GREP_REGEX_CHILD_ARG = "__grep-regex-child";
