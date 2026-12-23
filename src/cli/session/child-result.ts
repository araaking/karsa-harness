// Sub-agent result envelope (F1-10 / E4.6): caps large outputs with head+tail truncation,
// spills full text to `<sessionDir>/outputs/`, and frames content as untrusted external data.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frameUntrusted } from "../../shared/untrusted";

export const DEFAULT_MAX_RESULT_CHARS = 24_000;
const MIN_FLOOR_CHARS = 2_000;

export interface EnvelopeOptions {
  childId: string;
  outputsDir?: string;
  maxChars?: number;
  injectionScan?: boolean;
  /** Optional resume handle printed in the footer (F2-04). */
  resumeId?: string;
}

export function wrapChildResult(text: string, opts: EnvelopeOptions): { text: string; spillPath?: string; truncated: boolean } {
  const limit = opts.maxChars === 0 ? Number.POSITIVE_INFINITY : Math.max(MIN_FLOOR_CHARS, opts.maxChars ?? DEFAULT_MAX_RESULT_CHARS);
  let body = text;
  let spillPath: string | undefined;
  let truncated = false;

  if (text.length > limit) {
    truncated = true;
    const headLen = Math.floor(limit * 0.6);
    const tailLen = Math.floor(limit * 0.35);
    const head = text.slice(0, headLen);
    const tail = text.slice(text.length - tailLen);
    if (opts.outputsDir) {
      try {
        mkdirSync(opts.outputsDir, { recursive: true, mode: 0o700 });
        const safeId = opts.childId.replace(/[^A-Za-z0-9_-]/g, "_");
        spillPath = join(opts.outputsDir, `subagent-${safeId}.txt`);
        writeFileSync(spillPath, text, { encoding: "utf8", mode: 0o600 });
        if (process.platform !== "win32") chmodSync(spillPath, 0o600);
      } catch {
        spillPath = undefined;
      }
    }
    const omitted = text.length - headLen - tailLen;
    body = `${head}\n\n[... ${omitted} characters omitted${spillPath ? `; full output: ${spillPath}` : ""} ...]\n\n${tail}`;
  }

  const footerParts: string[] = [`child=${opts.childId}`];
  if (opts.resumeId) footerParts.push(`resume=${opts.resumeId}`);
  if (spillPath) footerParts.push(`full=${spillPath}`);
  const framed = frameUntrusted(`subagent:${opts.childId}`, body, { scan: opts.injectionScan === true });
  return {
    text: `${framed}\n[${footerParts.join(" ")}]`,
    ...(spillPath ? { spillPath } : {}),
    truncated,
  };
}
