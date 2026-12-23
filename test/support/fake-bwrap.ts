// A stand-in `bwrap` for tests on machines without bubblewrap: it records its arguments and runs what
// follows `--` UNSANDBOXED. It proves which commands go through the wrapper, never that they are isolated.

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface FakeBwrap {
  /** Folder to put first on PATH. */
  bin: string;
  /** One line per call: the whole argument list. Empty when it was never called. */
  calls(): Promise<string>;
}

export async function makeFakeBwrap(root: string): Promise<FakeBwrap> {
  const bin = join(root, "fake-bin");
  const log = join(bin, "calls.log");
  await mkdir(bin, { recursive: true });
  const script = `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`;
  await writeFile(join(bin, "bwrap"), script);
  await chmod(join(bin, "bwrap"), 0o755);
  return { bin, calls: () => readFile(log, "utf8").catch(() => "") };
}
