// `karsa trust [folder]`: mark a folder (default: this folder's git root) as trusted, so its
// AGENTS.md and .agents/skills are loaded. Untrusted folders have both withheld, with a warning.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadTrustedFolders, resolveHome, setFolderTrusted } from "../../config";
import { findTrustRoot } from "../../prompt";
import { CliError, errorMessage, type CliDeps } from "../deps";

export const TRUST_HELP = `Usage: karsa trust [options] [folder]

Trust a folder so Karsa loads its project instructions (AGENTS.md) and project skills
(.agents/skills). Without trust, both are withheld and Karsa warns once per session.
The folder defaults to the git root of the current folder (or the folder itself; a home folder
kept in git does not count for the folders under it).

Options:
  --list            List all currently trusted folder keys
  --revoke          Remove trust instead of granting it
  -h, --help        Show this help
`;

export async function trustCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      list: { type: "boolean" },
      revoke: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(TRUST_HELP);
    return 0;
  }
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  if (values.list === true) {
    if (values.revoke === true || positionals.length > 0) {
      throw new CliError("--list cannot be combined with --revoke or a folder.", 2);
    }
    const folders = [...loadTrustedFolders(home)].sort();
    if (folders.length === 0) deps.stdout.write("No trusted folders yet.\n");
    else for (const f of folders) deps.stdout.write(`${f}\n`);
    return 0;
  }
  if (positionals.length > 1) throw new CliError("Give at most one folder.", 2);
  const target = positionals[0] !== undefined ? resolve(deps.cwd, positionals[0]) : deps.cwd;
  const trusted = values.revoke !== true;
  if (trusted) {
    let isDir = false;
    try {
      isDir = statSync(target).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new CliError(`Folder does not exist or is not a directory: ${target}`, 1);
  }
  const root = findTrustRoot(target, deps.homedir ?? homedir());
  try {
    setFolderTrusted(home, root, trusted, deps.platform);
  } catch (e) {
    throw new CliError(errorMessage(e), 1);
  }
  deps.stdout.write(
    trusted
      ? `Trusted ${root}. Its AGENTS.md and .agents/skills will be loaded.\n`
      : `No longer trusting ${root}. Its AGENTS.md and .agents/skills will be withheld.\n`,
  );
  return 0;
}
