// Validation of image attachments BEFORE they enter the history (BUG-32): once a message with a bad
// image is in the history and the log, every later prompt re-sends it and fails, and resume replays
// it. Pure: base64 text (or bytes) in, a verdict out. The media type comes from the magic bytes, never
// from a file extension or a client-supplied MIME type.

import type { Content, Message } from "../llm/types";

export type ImageKind = "png" | "jpeg" | "gif" | "webp";

/** What an image block becomes after the provider rejected it (see `stripImageBlocks`). */
export const IMAGE_REMOVED_TEXT = "[image removed: the provider rejected it]";

/**
 * Replaces every image block of user and tool messages by `IMAGE_REMOVED_TEXT`. Pure and
 * deterministic, so the loop (after a provider rejection) and replay (on `history/strip-images`)
 * produce the same history. Messages without images are returned as they are.
 */
export function stripImageBlocks(messages: readonly Message[]): { messages: Message[]; removed: number } {
  let removed = 0;
  const out = messages.map((m): Message => {
    if (m.role === "assistant" || !m.content.some((c) => c.type === "image")) return m;
    const content = m.content.map((c): Content => {
      if (c.type !== "image") return c;
      removed++;
      return { type: "text", text: IMAGE_REMOVED_TEXT };
    });
    return { ...m, content };
  });
  return { messages: out, removed };
}

/** Anthropic rejects an image above 5 MB (decoded). */
export const MAX_IMAGE_BYTES_ANTHROPIC = 5 * 1024 * 1024;
/** Limit for every other provider (and the chat's own hard cap). */
export const MAX_IMAGE_BYTES_DEFAULT = 20 * 1024 * 1024;

export interface ImageInfo {
  kind: ImageKind;
  mediaType: string;
  /** Decoded size in bytes. */
  bytes: number;
}

const MEDIA_TYPES: Record<ImageKind, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** The image size limit for a provider name (`undefined` = unknown provider). */
export function imageByteLimit(provider?: string): number {
  return provider === "anthropic" ? MAX_IMAGE_BYTES_ANTHROPIC : MAX_IMAGE_BYTES_DEFAULT;
}

/** What the leading bytes say the file is, or `undefined` when it is not a supported image. */
export function sniffImageKind(head: Uint8Array): ImageKind | undefined {
  const at = (i: number): number => head[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpeg";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return "gif"; // "GIF8"
  if (
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && // "RIFF"
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50 // "WEBP"
  ) {
    return "webp";
  }
  return undefined;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function describeHead(head: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head.subarray(0, 16)).trimStart().toLowerCase();
  if (text.startsWith("<svg") || text.startsWith("<?xml")) return "SVG is not supported";
  if (text.startsWith("<")) return "that looks like text/HTML, not an image";
  return "unsupported or corrupt image data";
}

/**
 * Checks base64 image data: valid base64, a supported format by magic bytes (png, jpeg, gif, webp),
 * and its decoded size. `maxBytes` defaults to the provider-agnostic cap.
 */
export function sniffImage(base64: string, maxBytes: number = MAX_IMAGE_BYTES_DEFAULT): ImageInfo | { error: string } {
  if (base64 === "") return { error: "the image data is empty" };
  if (base64.startsWith("data:")) return { error: "send the raw base64 data, not a data: URL" };
  if (base64.length % 4 === 1 || !BASE64.test(base64)) return { error: "the image data is not valid base64" };
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - padding;
  const head = Buffer.from(base64.slice(0, 16), "base64");
  const kind = sniffImageKind(head);
  if (kind === undefined) return { error: describeHead(head) + " (supported: png, jpeg, gif, webp)" };
  if (bytes > maxBytes) return { error: sizeError(bytes, maxBytes) };
  return { kind, mediaType: MEDIA_TYPES[kind], bytes };
}

/** Same check for raw bytes (a file just read from disk). */
export function sniffImageBytes(data: Uint8Array, maxBytes: number = MAX_IMAGE_BYTES_DEFAULT): ImageInfo | { error: string } {
  if (data.length === 0) return { error: "the file is empty" };
  const kind = sniffImageKind(data.subarray(0, 16));
  if (kind === undefined) return { error: describeHead(data) + " (supported: png, jpeg, gif, webp)" };
  if (data.length > maxBytes) return { error: sizeError(data.length, maxBytes) };
  return { kind, mediaType: MEDIA_TYPES[kind], bytes: data.length };
}

function sizeError(bytes: number, maxBytes: number): string {
  const mb = (n: number): string => (n / (1024 * 1024)).toFixed(1);
  return `the image is ${mb(bytes)} MB; the limit is ${mb(maxBytes)} MB`;
}
