import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import {
  createCheckpointStore,
  listCheckpoints,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "../../src/cli/checkpoints";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const read = (name: string) => readFile(join(tmp.dir, "proj", name), "utf8");
const exists = async (name: string): Promise<boolean> => {
  try {
    await read(name);
    return true;
  } catch {
    return false;
  }
};

describe("shadow-git checkpoints (real git)", () => {
  test("checkpoint, modify, restore: content back, new files gone, deleted files returned", async () => {
    const cwd = join(tmp.dir, "proj");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "v1\n");
    await writeFile(join(cwd, "gone.txt"), "keep me\n");
    const store = createCheckpointStore(tmp.dir, "sess1", cwd);

    const ref1 = await takeCheckpoint(store, "prompt 1");
    expect(ref1).toBeDefined();
    // no changes -> no new checkpoint
    expect(await takeCheckpoint(store, "prompt 1 again")).toBeUndefined();

    await writeFile(join(cwd, "a.txt"), "v2\n");
    await writeFile(join(cwd, "new.txt"), "brand new\n");
    const { rm } = await import("node:fs/promises");
    await rm(join(cwd, "gone.txt"));
    const ref2 = await takeCheckpoint(store, "prompt 2");
    expect(ref2).toBeDefined();

    const list = await listCheckpoints(store);
    expect(list.map((c) => c.label)).toEqual(["prompt 2", "prompt 1"]);
    const target = await undoTarget(store);
    expect(target?.label).toBe("prompt 1");

    // Uncheckpointed change pending: restore must safety-commit it first.
    await writeFile(join(cwd, "a.txt"), "v3-uncheckpointed\n");
    const restored = await restoreCheckpoint(store, list.at(-1)!);
    expect(restored.safetyRef).toBeDefined();
    expect(await read("a.txt")).toBe("v1\n");
    expect(await exists("new.txt")).toBe(false);
    expect(await read("gone.txt")).toBe("keep me\n");
  }, 60_000);

  test("2-prompt /undo target only undoes the last prompt, rejects '..' sessionId, and removes non-ASCII untracked files", async () => {
    const { mkdir } = await import("node:fs/promises");
    const { deleteCheckpoints } = await import("../../src/cli/checkpoints");
    const cwd = join(tmp.dir, "proj2");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "base.txt"), "0\n");

    const store = createCheckpointStore(tmp.dir, "../escape", cwd);
    expect(store.gitDir.startsWith(join(tmp.dir, "checkpoints"))).toBe(true);

    await takeCheckpoint(store, "prompt 1");
    await writeFile(join(cwd, "p1.txt"), "from p1\n");
    await takeCheckpoint(store, "prompt 2");
    await writeFile(join(cwd, "p1.txt"), "modified in p2\n");
    await writeFile(join(cwd, "café-new.txt"), "untracked\n");

    // Workspace is dirty relative to "prompt 2", so undoTarget picks "prompt 2" (undoing ONLY prompt 2).
    const target = await undoTarget(store);
    expect(target?.label).toBe("prompt 2");
    const res = await restoreCheckpoint(store, target!);
    expect(res.removedUntracked).toBe(1);
    expect(await readFile(join(cwd, "p1.txt"), "utf8")).toBe("from p1\n");
    expect(await readFile(join(cwd, "café-new.txt"), "utf8").catch(() => undefined)).toBeUndefined();

    // Linear history: subsequent undoTarget skips safety/prompt 2 and lands on "prompt 1" when clean?
    // Wait: let's confirm clean undoTarget skips current HEAD and deleteCheckpoints cleans up.
    deleteCheckpoints(tmp.dir, "../escape");
    const afterDelete = await listCheckpoints(store);
    expect(afterDelete).toEqual([]);
  }, 60_000);
});

describe("chat /undo integration", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("a write in chat is undone by /undo to the pre-prompt state", async () => {
    await writeFile(join(sb.cwd, "note.txt"), "original\n");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "note.txt", content: "changed by agent\n" } }]),
        textReply("done"),
      ],
      stdin: scriptedStdin(["change the note", "/undo", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(await readFile(join(sb.cwd, "note.txt"), "utf8")).toBe("original\n");
    expect(h.out.text()).toContain("Undid to checkpoint");
  }, 60_000);
});
