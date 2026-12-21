// A raw-mode terminal made of two streams, for composer and picker tests.

import { PassThrough } from "node:stream";

export function fakeTty(columns = 80, rows = 30) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      stdin.isRaw = mode;
    },
  });
  let written = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  return { stdin, stdout, text: () => written, clear: () => void (written = "") };
}

/** Lets the stream deliver what was written to it. */
export const delivered = () => new Promise<void>((resolve) => setImmediate(resolve));
