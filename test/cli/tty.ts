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

/**
 * A console that goes deaf for good once its input was paused (`resume()` delivers nothing again),
 * which is how a Windows console can behave. `calls` counts what reached the terminal itself.
 */
export function windowsTty(columns = 80, rows = 30) {
  const tty = fakeTty(columns, rows);
  const { stdin } = tty;
  const calls = { pause: 0, resume: 0, raw: [] as boolean[] };
  const pause = stdin.pause.bind(stdin);
  const resume = stdin.resume.bind(stdin);
  const setRawMode = stdin.setRawMode.bind(stdin);
  stdin.pause = () => {
    calls.pause++;
    return pause();
  };
  stdin.resume = () => {
    calls.resume++;
    return calls.pause === 0 ? resume() : stdin;
  };
  stdin.setRawMode = (mode: boolean) => {
    calls.raw.push(mode);
    setRawMode(mode);
  };
  return { ...tty, calls };
}
