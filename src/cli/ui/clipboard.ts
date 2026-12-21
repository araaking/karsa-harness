// Reads an image from the OS clipboard (macOS, Linux Wayland/X11, Windows) into a private temp file
// inside the session's `outputs/` folder. Zero extra npm dependencies.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_IMAGE_BYTES_DEFAULT, sniffImageBytes } from "../../core";
import { errorMessage } from "../../shared/errors";

const CLIPBOARD_TIMEOUT_MS = 10_000;
const MAX_HELPER_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface ClipboardExecResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export type ClipboardExecAsync = (cmd: string, args: string[]) => Promise<ClipboardExecResult>;

/** Runs one helper without blocking; a missing, hung or too talkative helper counts as a failure. */
export function runClipboardHelper(cmd: string, args: string[], timeoutMs = CLIPBOARD_TIMEOUT_MS): Promise<ClipboardExecResult> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (status: number, stderr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out), stderr });
    };
    try {
      const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
      const stop = (reason: string) => {
        child.kill("SIGKILL");
        // A grandchild may still hold the pipe; do not wait for it.
        child.stdout.destroy();
        done(1, reason);
      };
      timer = setTimeout(() => stop("timed out"), timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_HELPER_OUTPUT_BYTES) stop("too much output");
        else out.push(chunk);
      });
      child.on("error", (e) => done(1, errorMessage(e)));
      child.on("close", (code) => done(code ?? 1));
    } catch (e) {
      done(1, errorMessage(e));
    }
  });
}

export type ClipboardImageResult =
  | { ok: true; path: string; mediaType: string; bytes: number }
  | { ok: false; error: string };

export interface ClipboardOptions {
  platform?: string;
  maxBytes?: number;
  now?: () => number;
}

type HelperCall = [cmd: string, args: string[]];
type Steps = Generator<HelperCall, ClipboardImageResult, ClipboardExecResult>;

const unreadable = (e: unknown): ClipboardImageResult => ({ ok: false, error: `Could not read the clipboard: ${errorMessage(e)}` });

/**
 * Extracts an image from the system clipboard and writes it into `outDir`, without blocking the
 * event loop. Never rejects: `{ ok: false, error }` says why there is no image.
 */
export async function readClipboardImageAsync(
  outDir: string,
  opts: ClipboardOptions & { exec?: ClipboardExecAsync } = {},
): Promise<ClipboardImageResult> {
  const exec = opts.exec ?? runClipboardHelper;
  try {
    const steps = clipboardSteps(outDir, opts);
    let step = steps.next();
    while (!step.done) step = steps.next(await exec(...step.value));
    return step.value;
  } catch (e) {
    return unreadable(e);
  }
}

/** The platform logic; it yields each helper command and receives its result. */
function* clipboardSteps(outDir: string, opts: ClipboardOptions): Steps {
  const platform = opts.platform ?? process.platform;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES_DEFAULT;
  const stamp = (opts.now ?? Date.now)();
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const target = join(outDir, `paste-${stamp}-${randomUUID().slice(0, 8)}.png`);

  const removeTarget = () => {
    try {
      unlinkSync(target);
    } catch {}
  };

  const validateSaved = (): ClipboardImageResult => {
    try {
      const st = lstatSync(target);
      if (!st.isFile() || st.isSymbolicLink()) {
        removeTarget();
        return { ok: false, error: "Clipboard output path is not a regular file." };
      }
      if (st.size > maxBytes) {
        removeTarget();
        return { ok: false, error: `Clipboard image exceeds max size (${st.size} > ${maxBytes} bytes).` };
      }
      const data = readFileSync(target);
      const checked = sniffImageBytes(data, maxBytes);
      if ("error" in checked) {
        removeTarget();
        return { ok: false, error: `Clipboard data is not a supported image: ${checked.error}` };
      }
      if (platform !== "win32") {
        try {
          chmodSync(target, 0o600);
        } catch {}
      }
      return { ok: true, path: target, mediaType: checked.mediaType, bytes: checked.bytes };
    } catch {
      return { ok: false, error: "No image found in clipboard." };
    }
  };

  if (platform === "darwin") {
    const pngpaste = yield ["pngpaste", [target]];
    if (pngpaste.status === 0) return validateSaved();
    if (/[\r\n]/.test(target)) {
      return { ok: false, error: "Clipboard output path contains invalid newline characters." };
    }

    const script = [
      `set imgData to the clipboard as «class PNGf»`,
      `set fp to open for access POSIX file "${target.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}" with write permission`,
      `set eof fp to 0`,
      `write imgData to fp`,
      `close access fp`,
    ];
    const osa = yield ["osascript", script.flatMap((l) => ["-e", l])];
    if (osa.status === 0) return validateSaved();
    removeTarget();
    return {
      ok: false,
      error: "No image found in clipboard. Copy a screenshot/image first (or paste its file path).",
    };
  }

  if (platform === "linux") {
    for (const [cmd, args] of [
      ["wl-paste", ["--no-newline", "--type", "image/png"]],
      ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
    ] as const) {
      const res = yield [cmd, [...args]];
      if (res.status === 0 && res.stdout.length > 0) {
        const checked = sniffImageBytes(res.stdout, maxBytes);
        if ("error" in checked) return { ok: false, error: `Clipboard data is not a supported image: ${checked.error}` };
        writeFileSync(target, res.stdout, { mode: 0o600 });
        return { ok: true, path: target, mediaType: checked.mediaType, bytes: checked.bytes };
      }
    }
    return {
      ok: false,
      error: "No image found in clipboard (requires wl-paste on Wayland or xclip on X11; or paste a file path).",
    };
  }

  if (platform === "win32") {
    const escaped = target.replaceAll("'", "''");
    const ps =
      `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ` +
      `$img = [Windows.Forms.Clipboard]::GetImage(); ` +
      `if ($null -eq $img) { exit 2 }; ` +
      `$img.Save('${escaped}', [Drawing.Imaging.ImageFormat]::Png); ` +
      `$img.Dispose()`;
    const res = yield ["powershell", ["-NoProfile", "-STA", "-Command", ps]];
    if (res.status === 0) return validateSaved();
    removeTarget();
    return {
      ok: false,
      error: "No image found in clipboard. Copy a screenshot/image first (or paste its file path).",
    };
  }

  return { ok: false, error: `Clipboard image paste is not supported on ${platform}; paste a file path instead.` };
}
