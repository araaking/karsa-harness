// Bounded workspace diff between a shadow-git checkpoint and the current worktree.

import { isSecretPath } from "../../core";
import { gitBounded, runGit } from "./checkpoint-git";
import { exclusive, resolveRef, stageWorktreeWith, withTempIndex } from "./checkpoint-repo";
import type { CheckpointStore, DiffFile, WorkspaceDiff } from "./checkpoint-types";

/** Longest patch line kept; the rest of it is dropped. */
const DIFF_LINE_CHARS = 500;
const DIFF_PATCH_BYTES = 64 * 1024;

const DIFF_ARGS = ["diff", "--cached", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv"];

/**
 * What differs between checkpoint `base` and the worktree now, untracked files included. Only the
 * shadow index changes. Secret files are never listed, not even ones an older snapshot holds.
 */
export function diffWorkspace(store: CheckpointStore, base: string, maxLines: number): Promise<WorkspaceDiff> {
  return exclusive(store, async () => {
    const parent = await resolveRef(store, store.ref);
    return withTempIndex(store, parent, async (gitOpts) => {
      await stageWorktreeWith(store, gitOpts);
      const files: DiffFile[] = [];
      const hidden: string[] = [];
      // `added<TAB>removed<TAB>path<NUL>`; a binary file has `-` for both counts.
      for (const entry of (await runGit(store, [...DIFF_ARGS, "--numstat", "-z", base], undefined, gitOpts)).split("\0")) {
        const [added, removed, ...rest] = entry.split("\t");
        const path = rest.join("\t");
        if (path === "") continue;
        if (isSecretPath(path)) hidden.push(path);
        else files.push({ path, added: Number(added) || 0, removed: Number(removed) || 0 });
      }
      if (maxLines === 0 || files.length === 0) return { files, patch: [], cutFiles: [] };
      let text = "";
      let lines = 0;
      let full = false;
      const exclude = hidden.map((path) => `:(top,exclude,literal)${path}`);
      await gitBounded(
        store,
        [...DIFF_ARGS, base, "--", ":/", ...exclude],
        60_000,
        (chunk) => {
          text += chunk;
          for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) lines++;
          full = lines > maxLines || text.length > DIFF_PATCH_BYTES;
          return full;
        },
        gitOpts,
      );
      const all = text.slice(0, DIFF_PATCH_BYTES).split("\n");
      if (all.at(-1) === "") all.pop();
      const cut = full || all.length > maxLines;
      const patch = all.slice(0, maxLines).map((line) => (line.length > DIFF_LINE_CHARS ? `${line.slice(0, DIFF_LINE_CHARS)}…` : line));
      // Patch and numstat list the files in the same order, so the last file begun is the cut one.
      const begun = patch.filter((line) => line.startsWith("diff --git ")).length;
      return { files, patch, cutFiles: cut ? files.slice(Math.max(0, begun - 1)).map((f) => f.path) : [] };
    });
  });
}
