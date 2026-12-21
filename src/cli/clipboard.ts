// Reads an image from the OS clipboard (macOS, Linux Wayland/X11, Windows) into a private temp file
// inside the session's `outputs/` folder. Zero extra npm dependencies.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_IMAGE_BYTES_DEFAULT, sniffImageBytes } from "../core";

const CLIPBOARD_TIMEOUT_MS = 10_000;

export interface ClipboardExecResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export type ClipboardExec = (cmd: string, args: string[]) => ClipboardExecResult;

function defaultExec(cmd: string, args: string[]): ClipboardExecResult {
  const res = spawnSync(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: CLIPBOARD_TIMEOUT_MS });
  return {
    status: res.status ?? 1,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

export type ClipboardImageResult =
  | { ok: true; path: string; mediaType: string; bytes: number }
  | { ok: false; error: string };

/**
 * Extracts an image from the system clipboard and writes it into `outDir`.
 * Returns `{ ok: false, error }` with a short explanation when no image or helper is available.
 */
export function readClipboardImage(
  outDir: string,
  opts: {
    platform?: string;
    maxBytes?: number;
    now?: () => number;
    exec?: ClipboardExec;
  } = {},
): ClipboardImageResult {
  const platform = opts.platform ?? process.platform;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES_DEFAULT;
  const exec = opts.exec ?? defaultExec;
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
    const pngpaste = exec("pngpaste", [target]);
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
    const osa = exec("osascript", script.flatMap((l) => ["-e", l]));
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
      const res = exec(cmd, [...args]);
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
    const res = exec("powershell", ["-NoProfile", "-STA", "-Command", ps]);
    if (res.status === 0) return validateSaved();
    removeTarget();
    return {
      ok: false,
      error: "No image found in clipboard. Copy a screenshot/image first (or paste its file path).",
    };
  }

  return { ok: false, error: `Clipboard image paste is not supported on ${platform}; paste a file path instead.` };
}
