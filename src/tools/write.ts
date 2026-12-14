import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import {
  capDiffText,
  errnoCode,
  errorMessage,
  errorResult,
  looksBinary,
  resolvePath,
  textResult,
  validate,
} from "./util";

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to write (absolute, or relative to the working directory)." }),
  content: Type.String({ description: "Full file content (UTF-8). Replaces any existing content." }),
});

export function createWriteTool(options: { cwd: string }): Tool {
  return {
    name: "write",
    description:
      "Write a file with the given content, creating parent directories. Overwrites an existing file completely.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("write", schema, params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      const bytes = v.ok ? Buffer.byteLength(v.value.content, "utf8") : 0;
      return { action: "write", resource, summary: `Write ${bytes} bytes to ${resource}` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("write", schema, params);
      if (!v.ok) return errorResult(v.error);
      const abs = resolvePath(options.cwd, v.value.path);
      let existed = false;
      let previousText: string | undefined;
      try {
        const s = await stat(abs);
        if (s.isDirectory()) return errorResult(`${abs} is a directory; cannot write a file there.`);
        existed = true;
        // Previous content feeds the UI diff only; an unreadable/binary/oversized file just omits it.
        if (s.size <= 256 * 1024) {
          const buf = await readFile(abs).catch(() => undefined);
          if (buf && !looksBinary(buf)) previousText = buf.toString("utf8");
        }
      } catch (e) {
        if (errnoCode(e) !== "ENOENT") return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }
      try {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, v.value.content, "utf8");
      } catch (e) {
        return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }
      const bytes = Buffer.byteLength(v.value.content, "utf8");
      const newCapped = capDiffText(v.value.content);
      const oldCapped = previousText !== undefined ? capDiffText(previousText) : undefined;
      // Only emit diff when new file OR previousText was read; omitting oldText on an existing
      // large/binary file would mislead ACP UIs into showing it as a newly created file.
      const diff =
        !existed || oldCapped !== undefined
          ? {
              path: abs,
              ...(oldCapped ? { oldText: oldCapped.text } : {}),
              newText: newCapped.text,
              truncated: newCapped.truncated || (oldCapped?.truncated ?? false),
            }
          : undefined;
      return textResult(`${existed ? "Overwrote" : "Created"} ${abs} (${bytes} bytes)`, {
        path: abs,
        bytes,
        created: !existed,
        overwritten: existed,
        ...(diff ? { diff } : {}),
      });
    },
  };
}
