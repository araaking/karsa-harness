// Incremental Server-Sent-Events parser (WHATWG "Server-sent events" parsing rules).
// Works on bytes: UTF-8 characters split across chunks are reassembled, lines split across
// chunks are reassembled, "\n", "\r\n" and "\r" all end a line.

export interface SseEvent {
  /** Value of the last `event:` field of the block, if any. */
  event: string | undefined;
  /** All `data:` lines of the block joined with "\n". */
  data: string;
}

/** Sentinel some providers (OpenAI style) send as the last `data:` line. */
export const SSE_DONE = "[DONE]";

export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private dataLines: string[] = [];
  private eventName: string | undefined;
  private atStart = true;

  /** Feeds a chunk (bytes or text); returns the events completed by it. */
  push(chunk: Uint8Array | string): SseEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    return this.consume(text);
  }

  /**
   * Signals end of input. A final event that lacks its terminating blank line is still
   * delivered (lenient: a lost last event would also lose the usage numbers).
   */
  end(): SseEvent[] {
    const out = this.consume(this.decoder.decode());
    let rest = this.buffer;
    this.buffer = "";
    if (rest.endsWith("\r")) rest = rest.slice(0, -1);
    if (rest.length > 0) this.handleLine(rest, out);
    this.dispatch(out);
    return out;
  }

  private consume(text: string): SseEvent[] {
    const out: SseEvent[] = [];
    let buf = this.buffer + text;
    if (this.atStart && buf.length > 0) {
      if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
      this.atStart = false;
    }
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (c === 10) {
        this.handleLine(buf.slice(start, i), out);
        start = i + 1;
      } else if (c === 13) {
        // A trailing "\r" may be the first half of "\r\n": wait for the next chunk.
        if (i === buf.length - 1) break;
        this.handleLine(buf.slice(start, i), out);
        if (buf.charCodeAt(i + 1) === 10) i++;
        start = i + 1;
      }
    }
    this.buffer = buf.slice(start);
    return out;
  }

  private handleLine(line: string, out: SseEvent[]): void {
    if (line === "") {
      this.dispatch(out);
      return;
    }
    if (line.charCodeAt(0) === 58) return; // ":" comment line
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
    // "id" and "retry" carry nothing we need.
  }

  private dispatch(out: SseEvent[]): void {
    if (this.dataLines.length > 0) out.push({ event: this.eventName, data: this.dataLines.join("\n") });
    this.dataLines = [];
    this.eventName = undefined;
  }
}

/**
 * Reads a byte stream and yields SSE events. Ends at the `[DONE]` sentinel (not yielded), at the end
 * of the stream, or promptly when `signal` aborts (the reader is cancelled). Read errors propagate.
 */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, void> {
  const reader = body.getReader();
  const parser = new SseParser();
  // One abort listener for the whole stream: a `Promise.race` against one long-lived promise would keep
  // every chunk until the stream ends.
  let wake: ((v: undefined) => void) | undefined;
  const onAbort = (): void => wake?.(undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  const readOrAbort = () =>
    new Promise<Awaited<ReturnType<typeof reader.read>> | undefined>((resolve, reject) => {
      wake = resolve;
      reader.read().then(resolve, reject);
      if (signal?.aborted) resolve(undefined);
    });
  try {
    while (true) {
      const result = await readOrAbort();
      if (result === undefined) return;
      if (result.done) break;
      for (const event of parser.push(result.value)) {
        if (event.data === SSE_DONE) return;
        yield event;
      }
    }
    for (const event of parser.end()) {
      if (event.data === SSE_DONE) return;
      yield event;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
  }
}
