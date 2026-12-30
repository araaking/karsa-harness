// On a Mac without the Xcode Command Line Tools, /usr/bin/git is only a stand-in: running it opens a
// dialog that offers to install them. What Karsa would run by itself asks here first. Looking at files
// only: `xcrun` and `xcode-select` are never run.

import { existsSync } from "node:fs";
// The paths asked about are a Mac's, whatever machine runs this (the tests run on Windows too).
import { posix } from "node:path";
import type { Env } from "../deps";

const STAND_IN = "/usr/bin/git";

/** Where the real git behind the stand-in can be; `xcode-select` keeps a link to the folder it chose. */
const DEVELOPER_DIRS = [
  "/var/db/xcode_select_link",
  "/Applications/Xcode.app/Contents/Developer",
  "/Library/Developer/CommandLineTools",
];

export interface Machine {
  platform?: string;
  exists?: (path: string) => boolean;
}

/** Would `git`, run with `env`, only open that dialog? */
export function gitIsStandIn(env: Env, { platform = process.platform, exists = existsSync }: Machine = {}): boolean {
  // A DEVELOPER_DIR of the user's own says where the tools are.
  if (platform !== "darwin" || env.DEVELOPER_DIR) return false;
  const dirs = (env.PATH || "/usr/bin:/bin").split(":").filter((dir) => dir !== "");
  if (dirs.map((dir) => posix.join(dir, "git")).find(exists) !== STAND_IN) return false;
  return !DEVELOPER_DIRS.some((dir) => exists(posix.join(dir, "usr/bin/git")));
}
