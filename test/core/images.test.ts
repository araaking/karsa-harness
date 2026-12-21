import { describe, expect, test } from "bun:test";
import {
  imageByteLimit,
  MAX_IMAGE_BYTES_ANTHROPIC,
  sniffImage,
  sniffImageBytes,
} from "../../src/core";

const b64 = (bytes: number[]): string => Buffer.from(bytes).toString("base64");
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10];
const GIF = [...Buffer.from("GIF89a")];
const WEBP = [...Buffer.from("RIFF"), 1, 0, 0, 0, ...Buffer.from("WEBPVP8 ")];

describe("sniffImage (magic bytes)", () => {
  test("detects png, jpeg, gif, webp regardless of the name", () => {
    expect(sniffImage(b64(PNG))).toMatchObject({ kind: "png", mediaType: "image/png" });
    expect(sniffImage(b64(JPEG))).toMatchObject({ kind: "jpeg", mediaType: "image/jpeg" });
    expect(sniffImage(b64(GIF))).toMatchObject({ kind: "gif", mediaType: "image/gif" });
    expect(sniffImage(b64(WEBP))).toMatchObject({ kind: "webp", mediaType: "image/webp" });
  });

  test("rejects SVG, HTML, text and garbage", () => {
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64"))).toEqual({
      error: expect.stringContaining("SVG"),
    });
    expect(sniffImage(Buffer.from("<html><body>").toString("base64"))).toEqual({ error: expect.stringContaining("not an image") });
    expect(sniffImage(Buffer.from("hello world, definitely text").toString("base64"))).toHaveProperty("error");
    // HEIC (ftyp box) is not supported either.
    expect(sniffImage(b64([0, 0, 0, 0x18, ...Buffer.from("ftypheic")]))).toHaveProperty("error");
  });

  test("rejects non-base64, data: URLs and empty data", () => {
    expect(sniffImage("")).toHaveProperty("error");
    expect(sniffImage("not base64 !!!")).toEqual({ error: expect.stringContaining("base64") });
    expect(sniffImage(`data:image/png;base64,${b64(PNG)}`)).toEqual({ error: expect.stringContaining("data: URL") });
  });

  test("size is the decoded size and the limit is per provider", () => {
    const big = Buffer.concat([Buffer.from(PNG), Buffer.alloc(6 * 1024 * 1024)]);
    const data = big.toString("base64");
    expect(sniffImage(data, imageByteLimit("openai-compat"))).toMatchObject({ kind: "png", bytes: big.length });
    const r = sniffImage(data, imageByteLimit("anthropic"));
    expect(r).toEqual({ error: expect.stringMatching(/6\.0 MB.*5\.0 MB/) });
    expect(MAX_IMAGE_BYTES_ANTHROPIC).toBe(5 * 1024 * 1024);
    expect(sniffImageBytes(big, imageByteLimit("anthropic"))).toHaveProperty("error");
    expect(sniffImageBytes(big)).toMatchObject({ kind: "png" });
  });
});
