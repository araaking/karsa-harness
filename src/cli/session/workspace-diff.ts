// What changed in the workspace since a checkpoint of this session, read from the shadow repo
// (the user's .git is never touched): the text of `/diff` and the counts behind the change line.

import { stripTerminalControls, stripTerminalControlsMultiline } from "../../shared/terminal-text";
import { createCheckpointStore, diffWorkspace, isPromptLabel, listCheckpoints, type CheckpointStore, type DiffFile } from "../store/checkpoints";
import { errorMessage, type CliDeps } from "../deps";
import type { LoadedConfig, Session } from "./session";

export interface WorkspaceInputs {
  loaded: Pick<LoadedConfig, "home">;
  deps: Pick<CliDeps, "env">;
  cwd: string;
  session: Pick<Session, "sessionId" | "listCheckpoints">;
  color: boolean;
}

/** Most patch lines `/diff` prints. */
export const DIFF_MAX_LINES = 400;
const NAMED_FILES = 20;

function storeFor(i: WorkspaceInputs): CheckpointStore {
  const store = createCheckpointStore(i.loaded.home, i.session.sessionId, i.cwd);
  store.env = i.deps.env;
  return store;
}

const totals = (files: readonly DiffFile[]): string => {
  const sum = (key: "added" | "removed") => files.reduce((n, f) => n + f[key], 0);
  return `${files.length} file${files.length === 1 ? "" : "s"} changed, +${sum("added")} -${sum("removed")}`;
};

/** `3 files changed, +40 -12` since `ref`, or `undefined` when nothing changed. */
export async function changesSince(i: WorkspaceInputs, ref: string): Promise<string | undefined> {
  const { files } = await diffWorkspace(storeFor(i), ref, 0);
  return files.length === 0 ? undefined : totals(files);
}

function paint(line: string): string {
  const code = /^(diff --git |index |--- |\+\+\+ |new file |deleted file )/.test(line)
    ? 1
    : line.startsWith("+")
      ? 32
      : line.startsWith("-")
        ? 31
        : line.startsWith("@@")
          ? 36
          : 0;
  return code === 0 ? line : `\x1b[${code}m${line}\x1b[0m`;
}

/** Since the last prompt started, or (`all`) since the session's first checkpoint. */
export async function workspaceDiffText(i: WorkspaceInputs, all: boolean): Promise<string> {
  if (i.deps.env.KARSA_NO_CHECKPOINTS === "1") return "No diff: workspace checkpoints are disabled (KARSA_NO_CHECKPOINTS=1).";
  try {
    // Waits for a snapshot still being taken.
    await i.session.listCheckpoints();
    const store = storeFor(i);
    const prompts = (await listCheckpoints(store, 10_000)).filter((c) => isPromptLabel(c.label));
    const base = all ? prompts.at(-1) : prompts[0];
    if (!base) return "No checkpoints yet for this session, so there is nothing to compare with.";
    const since = all ? "since the first checkpoint of this session" : "since the last prompt started";
    const diff = await diffWorkspace(store, base.ref, DIFF_MAX_LINES);
    if (diff.files.length === 0) return `No changes ${since}.`;
    const patch = diff.patch.map((line) => stripTerminalControlsMultiline(line));
    const lines = [`${totals(diff.files)} (${since})`, "", ...(i.color ? patch.map(paint) : patch)];
    if (diff.cutFiles.length > 0) {
      const more = diff.cutFiles.length - NAMED_FILES;
      lines.push(
        "",
        `Diff cut after ${patch.length} lines. Not shown in full (${diff.cutFiles.length} file${diff.cutFiles.length === 1 ? "" : "s"}): ` +
          `${diff.cutFiles.slice(0, NAMED_FILES).map(stripTerminalControls).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
      );
    }
    return lines.join("\n");
  } catch (e) {
    return `Diff failed: ${stripTerminalControls(errorMessage(e))}`;
  }
}
