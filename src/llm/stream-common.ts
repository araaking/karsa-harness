// What both streaming adapters do around their own wire format: send with retries and turn a failed
// response into an error event, and give each request its guard.

import { errorMessage } from "../shared/errors";
import { redact, type FetchFn, type SleepFn } from "./http";
import { httpErrorEvent, networkErrorEvent } from "./overflow";
import { fetchWithRetry } from "./retry";
import { RequestGuard, type TimeoutOptions } from "./timeouts";
import type { LlmClient, LlmRequest, StreamEvent } from "./types";

export interface PostOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  doFetch: FetchFn;
  sleep: SleepFn;
  signal: AbortSignal;
  guard: RequestGuard;
  secrets: readonly string[];
  onRetry?: LlmRequest["onRetry"];
}

/** The response body of a successful POST, or `undefined` after yielding the error (nothing on abort). */
export async function* postStream(o: PostOptions): AsyncGenerator<StreamEvent, ReadableStream<Uint8Array> | undefined, void> {
  let res: Response;
  try {
    res = await fetchWithRetry(
      () => o.guard.send((signal) => o.doFetch(o.url, { method: "POST", headers: o.headers, body: o.body, signal })),
      { signal: o.signal, sleep: o.sleep, ...(o.onRetry ? { onRetry: o.onRetry } : {}) },
    );
  } catch (e) {
    if (!o.signal.aborted) yield networkErrorEvent(redact(`Network error: ${errorMessage(e)}`, o.secrets));
    return undefined;
  }
  if (!res.ok) yield await httpErrorEvent(res, o.secrets);
  else if (!res.body) yield networkErrorEvent("Empty response body");
  else return res.body;
  return undefined;
}

/** An `LlmClient` over `run`, with a fresh request guard that is disposed however the stream ends. */
export function guardedClient(
  options: TimeoutOptions,
  run: (request: LlmRequest, signal: AbortSignal, guard: RequestGuard) => AsyncGenerator<StreamEvent, void, void>,
): LlmClient {
  return {
    async *stream(request: LlmRequest, signal: AbortSignal): AsyncGenerator<StreamEvent, void, void> {
      const guard = new RequestGuard(signal, options);
      try {
        yield* run(request, signal, guard);
      } finally {
        guard.dispose();
      }
    },
  };
}
