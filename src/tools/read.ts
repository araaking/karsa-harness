import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, open, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { hashContent, type FileStateStore } from "../core/file-state";
import { MAX_IMAGE_BYTES_DEFAULT, sniffImageBytes, sniffImageKind } from "../core/images";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { lineAnchor } from "./edit";
import { MAX_BYTES, MAX_LINES, byteLength, sliceBytesStart, splitLines } from "./truncate";
import { extractOutline, formatOutlineFooter } from "./outline";
import { errnoCode, errorMessage } from "../shared/errors";
import { errorResult, looksBinary, resolvePath, safeFileName, textResult, validate } from "./util";

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to read (absolute, or relative to the working directory)." }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line number to start from." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read." })),
});

/** Files larger than this are refused rather than loaded whole. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** Text files above this are read in chunks, keeping only the lines asked for. */
const CHUNKED_BYTES = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

interface LineWindow {
  /** Lines from `offset` on: as many as may be shown, at most one past the byte cap. */
  lines: string[];
  total: number;
  bytes: number;
  hash: string;
}

/**
 * Reads the whole file in chunks (the hash and the line count need every byte) while holding only the
 * lines to show. Returns undefined when the start looks binary.
 */
async function readWindow(abs: string, offset: number, maxLines: number): Promise<LineWindow | undefined> {
  const hash = createHash("sha1");
  const lines: string[] = [];
  let kept = 0;
  let total = 0;
  let bytes = 0;
  // The line being read, cut just past the byte cap: more of it could never be shown.
  let parts: Buffer[] = [];
  let partBytes = 0;
  let unfinished = false;
  const wanted = () => total + 1 >= offset && lines.length < maxLines && kept <= MAX_BYTES;
  const take = (piece: Buffer) => {
    const room = MAX_BYTES + 4 - partBytes;
    if (!wanted() || room <= 0 || piece.length === 0) return;
    // Copied: the chunk buffer is reused for the next read.
    const cut = Buffer.from(piece.subarray(0, room));
    parts.push(cut);
    partBytes += cut.length;
  };
  const end = () => {
    if (wanted()) {
      const line = Buffer.concat(parts).toString("utf8");
      lines.push(line);
      kept += byteLength(line) + 1;
    }
    total++;
    parts = [];
    partBytes = 0;
    unfinished = false;
  };
  const file = await open(abs, "r");
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      const data = chunk.subarray(0, bytesRead);
      if (bytes === 0 && looksBinary(data)) return undefined;
      bytes += bytesRead;
      hash.update(data);
      let start = 0;
      for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
        take(data.subarray(start, nl));
        end();
        start = nl + 1;
      }
      if (start < data.length) {
        take(data.subarray(start));
        unfinished = true;
      }
    }
  } finally {
    await file.close();
  }
  if (unfinished) end();
  return { lines, total, bytes, hash: hash.digest("hex") };
}

export function createReadTool(options: {
  cwd: string;
  outputsDir?: string;
  fileState?: FileStateStore;
  maxImageBytes?: number;
  anchors?: boolean;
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

      const maxLines = Math.min(limit ?? MAX_LINES, MAX_LINES);
      let seen: LineWindow | undefined;
      let whole: Buffer | undefined;
      try {
        if (size > CHUNKED_BYTES && !IMAGE_EXTS.has(extname(abs).toLowerCase())) seen = await readWindow(abs, offset, maxLines);
        if (!seen) {
          const fh = await open(abs, "r");
          try {
            const all = Buffer.alloc(size);
            let read = 0;
            while (read < size) {
              const r = await fh.read(all, read, size - read, read);
              if (r.bytesRead === 0) break;
              read += r.bytesRead;
            }
            whole = all.subarray(0, read);
          } finally {
            await fh.close();
          }
        }
      } catch (e) {
        return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      if (whole) {
        const buf = whole;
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
        const all = splitLines(buf.toString("utf8"));
        seen = { lines: all.slice(offset - 1, offset - 1 + maxLines), total: all.length, bytes: buf.length, hash: hashContent(buf) };
      }
      const { lines: window, total, bytes: fileBytes, hash } = seen!;
      // What the model is about to see: remember it, so edit/write can tell whether the file moved on
      // since, and whether all of it was shown.
      const remember = (first: number, last: number) =>
        options.fileState?.recordRead(abs, { mtimeMs, size: fileBytes }, hash, { first, last, total });

      if (total === 0) {
        remember(1, 0);
        return textResult("[file is empty]", { path: abs, totalLines: 0 });
      }
      if (offset > total) {
        return errorResult(`offset ${offset} is beyond the end of the file (${total} lines).`);
      }

      const out: string[] = [];
      let bytes = 0;
      let cutLine = false;
      let cutByCap = false;
      for (const line of window) {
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
      // A cut line was not shown whole, so it does not count as seen.
      remember(first, cutLine ? first - 1 : last);
      let text = options.anchors
        ? out.map((line, idx) => `${lineAnchor(first + idx, line)}| ${line}`).join("\n")
        : out.join("\n");
      const complete = first === 1 && last === total && !cutLine;
      // Cut by the line/byte caps (not by the caller's own limit): keep the whole file reachable, as bash does.
      let spillPath: string | undefined;
      if (cutByCap && options.outputsDir) {
        const target = join(options.outputsDir, `${safeFileName(toolCallId)}.txt`);
        try {
          await mkdir(options.outputsDir, { recursive: true, mode: 0o700 });
          if (whole) await writeFile(target, whole, { mode: 0o600 });
          else await copyFile(abs, target);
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
        // A map of what was NOT shown, for a read the caps cut off. A ranged read is the model already
        // navigating: it gets none (F2-11).
        if (whole && cutByCap && offset === 1) {
          const outlineFooter = formatOutlineFooter(extractOutline(abs, whole.toString("utf8"), undefined, last));
          if (outlineFooter) text += `\n${outlineFooter}`;
        }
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
