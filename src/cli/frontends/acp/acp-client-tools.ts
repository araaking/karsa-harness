// The `read`, `write` and `bash` tools when the ACP client provides the file system or the terminal.

import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import type { ClientFs, ClientTerminal } from "../../../acp";
import { hashContent, withPathLock, type FileStateStore, type Tool } from "../../../core";
import { truncateMiddle } from "../../../tools";
import { capDiffText, fileStateProblem, looksBinary } from "../../../tools/util";
import { errorMessage } from "../../deps";

const errResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const okResult = (text: string, details?: unknown) => ({
  content: [{ type: "text" as const, text }],
  ...(details !== undefined ? { details } : {}),
});

/** A `read` tool backed by the ACP client's file system instead of the local disk. */
export function clientReadTool(fs: ClientFs, cwd: string, fileState?: FileStateStore): Tool {
  const schema = Type.Object({
    path: Type.String({ minLength: 1, description: "File to read (absolute, or relative to the working directory)." }),
    offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number to start from." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
  });
  const absOf = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  return {
    name: "read",
    readOnly: true,
    description: "Read a text file from the client's file system (this client provides files over ACP, not the local disk).",
    parameters: schema,
    describe(params) {
      const raw = String(((params as { path?: unknown } | null)?.path ?? "") as string);
      const resource = raw !== "" ? absOf(raw) : raw;
      return { action: "read", resource, summary: `Read ${resource}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const path = typeof p.path === "string" ? p.path : "";
      if (path === "") return errResult("read needs a path.");
      const abs = absOf(path);
      let content: string;
      try {
        content = await fs.readTextFile(abs, signal);
      } catch (e) {
        return errResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      const lines = content.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      // What the model is about to see of the client's text: a local edit of the same content counts
      // as fresh, a local overwrite only when all of it was shown.
      const remember = (first: number, last: number) =>
        fileState?.recordRead(abs, { mtimeMs: 0, size: Buffer.byteLength(content, "utf8") }, hashContent(content), {
          first,
          last,
          total: lines.length,
        });
      const offset = typeof p.offset === "number" && p.offset >= 1 ? Math.floor(p.offset) : 1;
      const limit = typeof p.limit === "number" && p.limit >= 1 ? Math.floor(p.limit) : 2000;
      if (lines.length === 0 && offset <= 1) {
        remember(1, 0);
        return okResult("", { path: abs, totalLines: 0 }); // an empty file reads as empty, not as an error
      }
      if (offset > lines.length) return errResult(`offset ${offset} is beyond the end of the file (${lines.length} lines).`);
      const slice = lines.slice(offset - 1, offset - 1 + Math.min(limit, 2000)).join("\n");
      const capped = truncateMiddle(slice);
      // A cut drops lines from the middle, so then none of this window counts as seen.
      remember(offset, capped.truncated ? offset - 1 : offset - 1 + Math.min(limit, 2000, lines.length - offset + 1));
      const complete = offset === 1 && offset - 1 + Math.min(limit, 2000) >= lines.length && !capped.truncated;
      const text = complete
        ? capped.text
        : `${capped.text}\n[showing lines ${offset}-${offset - 1 + Math.min(limit, 2000, lines.length - offset + 1)} of ${lines.length}; use offset/limit to read more]`;
      return okResult(text, { path: abs, totalLines: lines.length });
    },
  };
}

/** A `write` tool backed by the ACP client's file system. */
export function clientWriteTool(fs: ClientFs, cwd: string, fileState?: FileStateStore): Tool {
  const schema = Type.Object({
    path: Type.String({ minLength: 1, description: "File to write (absolute, or relative to the working directory)." }),
    content: Type.String({ description: "The complete file content." }),
  });
  const absOf = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  return {
    name: "write",
    description: "Write a file on the client's file system (this client provides files over ACP, not the local disk).",
    parameters: schema,
    describe(params) {
      const raw = String(((params as { path?: unknown } | null)?.path ?? "") as string);
      const resource = raw !== "" ? absOf(raw) : raw;
      return { action: "write", resource, summary: `Write ${resource}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const path = typeof p.path === "string" ? p.path : "";
      const content = typeof p.content === "string" ? p.content : undefined;
      if (path === "" || content === undefined) return errResult("write needs a path and content.");
      const abs = absOf(path);
      let prevState = "unknown" as "absent" | "known" | "unknown";
      let previousText: string | undefined;
      const problem = await withPathLock(abs, async (): Promise<string | null> => {
        if (fs.canRead) {
          let prev: string | undefined;
          try {
            prev = await fs.readTextFile(abs, signal);
          } catch (e) {
            const msg = errorMessage(e).toLowerCase();
            if (msg.includes("not found") || msg.includes("enoent") || msg.includes("no such")) prevState = "absent";
            // Any other error may be how this client says "no such file": the local disk decides.
            else if (fileState && existsSync(abs)) return `Cannot check ${abs} before overwriting it: ${errorMessage(e)}`;
          }
          if (prev !== undefined) {
            const buf = Buffer.from(prev, "utf8");
            // The user may have changed the open buffer since the model read it.
            const status = fileState?.check(abs, { mtimeMs: 0, size: buf.length, hash: hashContent(prev) });
            const stale = status && fileStateProblem(status, abs, "overwrite");
            if (stale) return stale;
            if (buf.length <= 256 * 1024 && !looksBinary(buf)) {
              previousText = prev;
              prevState = "known";
            }
          }
        }
        try {
          await fs.writeTextFile(abs, content, signal);
        } catch (e) {
          return `Cannot write ${abs}: ${errorMessage(e)}`;
        }
        fileState?.recordWrite(abs, { mtimeMs: 0, size: Buffer.byteLength(content, "utf8") }, hashContent(content));
        return null;
      });
      if (problem !== null) return errResult(problem);
      const newCapped = capDiffText(content);
      const oldCapped = previousText !== undefined ? capDiffText(previousText) : undefined;
      const diff =
        prevState === "absent" || oldCapped !== undefined
          ? {
              path: abs,
              ...(oldCapped ? { oldText: oldCapped.text } : {}),
              newText: newCapped.text,
              truncated: newCapped.truncated || (oldCapped?.truncated ?? false),
            }
          : undefined;
      return okResult(`Wrote ${abs} (${Buffer.byteLength(content, "utf8")} bytes).`, {
        path: abs,
        ...(diff ? { diff } : {}),
      });
    },
  };
}

/** A `bash` tool backed by the ACP client's terminal. */
export function clientBashTool(
  term: ClientTerminal,
  cwd: string,
  bashCfg: { timeoutS: number; maxTimeoutS: number },
  /** The emergency stop: the client's terminal cannot be cut off from the network, so a network stop counts too. */
  stopped?: () => string | undefined,
): Tool {
  const schema = Type.Object({
    command: Type.String({ minLength: 1, description: "Shell command to run in the client's terminal." }),
    timeout_s: Type.Optional(Type.Integer({ minimum: 1, description: "Timeout in seconds (capped by the configured maximum)." })),
  });
  return {
    name: "bash",
    description: "Run a shell command in the client's terminal (this client provides execution over ACP, not the local shell).",
    parameters: schema,
    describe(params) {
      const command = String(((params as { command?: unknown } | null)?.command ?? "") as string);
      return { action: "bash", resource: command, summary: `Run: ${command}` };
    },
    async execute(_id, params, signal) {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const command = typeof p.command === "string" ? p.command : "";
      if (command === "") return errResult("bash needs a command.");
      const stop = stopped?.();
      if (stop !== undefined) return errResult(stop);
      const requested = typeof p.timeout_s === "number" && p.timeout_s >= 1 ? Math.floor(p.timeout_s) : bashCfg.timeoutS;
      const timeoutMs = Math.min(requested, bashCfg.maxTimeoutS) * 1000;
      const started = Date.now();
      let id: string;
      try {
        id = await term.create(command, [], cwd, signal);
      } catch (e) {
        return errResult(`The client terminal could not start the command: ${errorMessage(e)}`);
      }
      try {
        const waitP = term.waitForExit(id, signal).then(
          (v) => ({ kind: "exit" as const, v }),
          () => ({ kind: "exit" as const, v: null }),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutP = new Promise<{ kind: "timeout" }>((res) => {
          timer = setTimeout(() => res({ kind: "timeout" }), timeoutMs);
        });
        const abortP = new Promise<{ kind: "abort" }>((res) => {
          if (signal === undefined) return;
          if (signal.aborted) res({ kind: "abort" });
          else signal.addEventListener("abort", () => res({ kind: "abort" }), { once: true });
        });
        const raced = await Promise.race([waitP, timeoutP, abortP]);
        if (timer !== undefined) clearTimeout(timer);
        let exitStatus = raced.kind === "exit" ? raced.v : null;
        if (raced.kind !== "exit") {
          // Kill, then give the EXIT a short grace to actually land before collecting output —
          // fetching output/release immediately can lose the final output and leave the client's
          // process running. Cleanup calls deliberately carry NO abort signal: an aborted signal
          // would cancel the very requests that end the terminal.
          await term.kill(id).catch(() => {});
          const grace = await Promise.race([
            term.waitForExit(id).then((v) => v, () => null),
            new Promise<null>((res) => setTimeout(() => res(null), 2000)),
          ]);
          exitStatus = grace;
        }
        const out = await term.output(id).catch(() => ({ output: "", exitStatus: null }));
        if (exitStatus === null) exitStatus = out.exitStatus ?? null;
        const exitCode = exitStatus?.exitCode ?? null;
        const durationS = (Date.now() - started) / 1000;
        const body = truncateMiddle(out.output);
        const suffix =
          raced.kind === "abort"
            ? "[interrupted]"
            : raced.kind === "timeout"
              ? `[killed after ${Math.round(durationS)}s timeout]`
              : exitStatus?.signal
                ? `[terminated by ${exitStatus.signal}, ${durationS.toFixed(1)}s]`
                : `[exit ${exitCode ?? "?"}, ${durationS.toFixed(1)}s]`;
        const text = body.text !== "" ? `${body.text}\n${suffix}` : suffix;
        const isError = raced.kind !== "exit" || exitCode !== 0;
        return {
          content: [{ type: "text" as const, text }],
          details: { exitCode, durationS, truncated: body.truncated, timedOut: raced.kind === "timeout", terminalId: id },
          ...(isError ? { isError: true } : {}),
        };
      } finally {
        await term.release(id).catch(() => {});
      }
    },
  };
}
