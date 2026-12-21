import { chmod, mkdir, open, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { hashContent, type FileStateStore } from "../core/file-state";
import { MAX_IMAGE_BYTES_DEFAULT, sniffImageBytes, sniffImageKind } from "../core/images";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { MAX_BYTES, MAX_LINES, byteLength, sliceBytesStart, splitLines } from "./truncate";
import { errnoCode, errorMessage, errorResult, looksBinary, resolvePath, safeFileName, textResult, validate } from "./util";

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to read (absolute, or relative to the working directory)." }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number to start from." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
});

/** Files larger than this are refused rather than loaded whole. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function createReadTool(options: {
  cwd: string;
  outputsDir?: string;
  fileState?: FileStateStore;
  maxImageBytes?: number;
}): Tool {
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES_DEFAULT;
  return {
    name: "read",
    readOnly: true,
    description:
      "Read a text file (or view a png/jpg/gif/webp image). Returns raw text without line-number prefixes, at most 2000 lines or 50 KB per call. " +
      "Use offset (1-based line) and limit to read further.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("read", schema, params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      return { action: "read", resource, summary: `Read ${resource}` };
    },
    async execute(toolCallId, params): Promise<ToolResult> {
      const v = validate("read", schema, params);
      if (!v.ok) return errorResult(v.error);
      const { path, offset = 1, limit } = v.value;
      const abs = resolvePath(options.cwd, path);

      let size: number;
      let mtimeMs = 0;
      try {
        const s = await stat(abs);
        mtimeMs = s.mtimeMs;
        if (s.isDirectory()) return errorResult(`${abs} is a directory, not a file.`);
        size = s.size;
      } catch (e) {
        if (errnoCode(e) === "ENOENT") return errorResult(`File not found: ${abs}`);
        return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      if (size > MAX_FILE_BYTES) {
        return errorResult(`${abs} is too large to read (${size} bytes; limit ${MAX_FILE_BYTES}).`);
      }

      let buf: Buffer;
      try {
        const fh = await open(abs, "r");
        try {
          buf = Buffer.alloc(size);
          let read = 0;
          while (read < size) {
            const r = await fh.read(buf, read, size - read, read);
            if (r.bytesRead === 0) break;
            read += r.bytesRead;
          }
          buf = buf.subarray(0, read);
        } finally {
          await fh.close();
        }
      } catch (e) {
        return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      if (looksBinary(buf) || IMAGE_EXTS.has(extname(abs).toLowerCase())) {
        if (sniffImageKind(buf.subarray(0, 16)) !== undefined) {
          const checked = sniffImageBytes(buf, maxImageBytes);
          if ("error" in checked) return errorResult(`Cannot view image ${abs}: ${checked.error}`);
          return {
            content: [
              { type: "text", text: `Image ${abs} (${checked.mediaType}, ${checked.bytes} bytes)` },
              { type: "image", data: buf.toString("base64"), mediaType: checked.mediaType },
            ],
            details: { path: abs, mediaType: checked.mediaType, bytes: checked.bytes, image: true },
          };
        }
        if (looksBinary(buf)) return errorResult(`${abs} looks like a binary file; read only handles text or png/jpg/gif/webp images.`);
      }
      // What the model is about to see: remember it, so edit/write can tell whether the file moved on since.
      options.fileState?.recordRead(abs, { mtimeMs, size: buf.length }, hashContent(buf));

      const lines = splitLines(buf.toString("utf8"));
      const total = lines.length;
      if (total === 0) return textResult("[file is empty]", { path: abs, totalLines: 0 });
      if (offset > total) {
        return errorResult(`offset ${offset} is beyond the end of the file (${total} lines).`);
      }

      const maxLines = Math.min(limit ?? MAX_LINES, MAX_LINES);
      const out: string[] = [];
      let bytes = 0;
      let cutLine = false;
      let cutByCap = false;
      for (let i = offset - 1; i < total && out.length < maxLines; i++) {
        const line = lines[i]!;
        const cost = byteLength(line) + 1;
        if (bytes + cost > MAX_BYTES) {
          cutByCap = true;
          if (out.length === 0) {
            out.push(sliceBytesStart(line, MAX_BYTES));
            cutLine = true;
          }
          break;
        }
        out.push(line);
        bytes += cost;
      }
      if (!cutByCap && out.length >= maxLines && offset - 1 + out.length < total && maxLines === MAX_LINES) cutByCap = true;
      const first = offset;
      const last = offset + out.length - 1;
      let text = out.join("\n");
      const complete = first === 1 && last === total && !cutLine;
      // Cut by the line/byte caps (not by the caller's own limit): keep the whole file reachable, as bash does.
      let spillPath: string | undefined;
      if (cutByCap && options.outputsDir) {
        const target = join(options.outputsDir, `${safeFileName(toolCallId)}.txt`);
        try {
          await mkdir(options.outputsDir, { recursive: true, mode: 0o700 });
          await writeFile(target, buf, { mode: 0o600 });
          if (process.platform !== "win32") await chmod(target, 0o600).catch(() => {});
          spillPath = target;
        } catch {
          // best effort: the offset/limit hint still works
        }
      }
      if (!complete) {
        text += spillPath
          ? `\n[showing lines ${first}-${last} of ${total}; full file: ${spillPath}; use offset/limit to read more]`
          : `\n[showing lines ${first}-${last} of ${total}; use offset/limit to read more]`;
      }
      return textResult(text, {
        path: abs,
        firstLine: first,
        lastLine: last,
        totalLines: total,
        truncated: !complete,
        ...(spillPath ? { outputPath: spillPath } : {}),
      });
    },
  };
}
