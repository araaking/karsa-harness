// Provider fallback chain: try the primary client, and only when it fails BEFORE producing
// any content event, move to the next. Once content has streamed, an error is the caller's
// problem (restarting silently would duplicate output). Each client entry may pin its own
// model (the primary's entry leaves the request model untouched, so live model switches work).

import type { LlmClient, LlmRequest, StreamEvent } from "./types";

export interface FallbackEntry {
  client: LlmClient;
  /** Model for this entry; absent = the request's model as-is. */
  model?: string;
}

const FATAL_PATTERNS: RegExp[] = [
  /(?:^|[^\d.])(?:http\s*(?:status\s*)?|status\s*(?:code)?\s*[:=]?\s*)(?:400|401|403)\b|^(?:400|401|403)\b|\b(?:401\s+unauthor|403\s+forbidden|400\s+bad\s+request)\b/i,
  /unauthor|invalid[_\s-]?api[_\s-]?key|authentication|permission denied|forbidden/i,
  /refusal|declined to continue/i,
  /context[^\n]{0,40}(length|window|limit|exceed|max)/i,
  /invalid[_\s-]?request|bad request/i,
  /model[^\n]{0,30}not (found|exist)|unknown model|no such model/i,
];

/** Whether this error should NOT fall back (auth, refusal, bad request, context length, unknown model). */
export function isFatalLlmError(message: string): boolean {
  return FATAL_PATTERNS.some((re) => re.test(message));
}

export type LlmErrorClass = "fatal" | "fallback";

export function classifyLlmError(message: string): LlmErrorClass {
  return isFatalLlmError(message) ? "fatal" : "fallback";
}

export interface FallbackOptions {
  /** Per-entry cooldown in ms after `failureThreshold` consecutive pre-content failures. Default 60_000. */
  cooldownMs?: number;
  /** Consecutive pre-content failures before cooldown. Default 3. */
  failureThreshold?: number;
  /** Clock in ms (tests). Default Date.now. */
  now?: () => number;
}

interface EntryState {
  failures: number;
  cooldownUntil: number;
}

export function createFallbackLlmClient(entries: readonly FallbackEntry[], opts: FallbackOptions = {}): LlmClient {
  const cooldownMs = opts.cooldownMs ?? 60_000;
  const threshold = opts.failureThreshold ?? 3;
  const now = opts.now ?? Date.now;
  const states: EntryState[] = entries.map(() => ({ failures: 0, cooldownUntil: 0 }));

  const recordFailure = (state: EntryState): void => {
    state.failures++;
    if (state.failures >= threshold) {
      state.cooldownUntil = now() + cooldownMs;
      state.failures = 0;
    }
  };

  return {
    stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const gen = async function* (): AsyncGenerator<StreamEvent> {
        let lastError: string | undefined;
        for (let i = 0; i < entries.length; i++) {
          if (signal.aborted) return;
          const entry = entries[i]!;
          const state = states[i]!;
          // Skip cooling entries while any other entry is available; if all are cooling, try anyway.
          const anyAvailable = states.some((s) => s.cooldownUntil <= now());
          if (state.cooldownUntil > now() && anyAvailable) continue;
          const attemptRequest: LlmRequest = entry.model !== undefined ? { ...request, model: entry.model } : request;
          let started = false;
          let sawDone = false;
          let preContentError: string | undefined;
          try {
            for await (const ev of entry.client.stream(attemptRequest, signal)) {
              if (ev.type === "error") {
                if (!started) {
                  preContentError = ev.error;
                  break; // handle pre-content failure below
                }
                yield ev;
                return;
              }
              started = true;
              state.failures = 0;
              state.cooldownUntil = 0;
              if (ev.type === "done") {
                sawDone = true;
                yield { ...ev, model: ev.model ?? attemptRequest.model };
              } else {
                yield ev;
              }
            }
          } catch (err) {
            if (signal.aborted) return;
            const message = err instanceof Error ? err.message : String(err);
            if (started) {
              yield { type: "error", error: message };
              return;
            }
            preContentError = message;
          }
          if (sawDone || started) return;
          const failure = preContentError ?? "the provider stream ended without a response";
          lastError = failure;
          if (preContentError !== undefined && isFatalLlmError(preContentError)) {
            yield { type: "error", error: preContentError };
            return;
          }
          recordFailure(state);
        }
        if (!signal.aborted) {
          yield { type: "error", error: lastError ?? "all providers failed" };
        }
      };
      return gen();
    },
  };
}
