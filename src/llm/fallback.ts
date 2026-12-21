// Provider fallback chain: try the primary client, and only when it fails BEFORE producing
// any content event, move to the next. Once content has streamed, an error is the caller's
// problem (restarting silently would duplicate output). Each client entry may pin its own
// model (the primary's entry leaves the request model untouched, so live model switches work).

import { errorMessage } from "../shared/errors";
import { formatDuration } from "./timeouts";
import type { LlmClient, LlmErrorKind, LlmRequest, StreamEvent } from "./types";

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

/** Whether this error should NOT fall back, judged by its text only (deprecated: use the structured `kind`). */
export function isFatalLlmError(message: string): boolean {
  return FATAL_PATTERNS.some((re) => re.test(message));
}

export type LlmErrorClass = "fatal" | "fallback";

/** Kinds that end the chain: another provider cannot fix them (auth, bad request, overflow, refusal). */
const FATAL_KINDS: ReadonlySet<LlmErrorKind> = new Set<LlmErrorKind>([
  "auth",
  "refusal",
  "invalid_request",
  "context_overflow",
]);

/**
 * Classifies an error as `fatal` (surface it) or `fallback` (try the next provider). The structured
 * `kind` decides when the adapter set one; the text regexes are only the fallback for errors without one.
 */
export function classifyLlmError(e: string | { error: string; kind?: LlmErrorKind; status?: number }): LlmErrorClass {
  const err = typeof e === "string" ? { error: e } : e;
  if (err.kind !== undefined && err.kind !== "other") return FATAL_KINDS.has(err.kind) ? "fatal" : "fallback";
  return isFatalLlmError(err.error) ? "fatal" : "fallback";
}

export interface FallbackOptions {
  /** Cooldown in ms after `failureThreshold` consecutive pre-content failures of an unclassified kind, and the rate_limit/overloaded default. Default 60_000. */
  cooldownMs?: number;
  /** Consecutive pre-content failures before cooldown. Default 3. */
  failureThreshold?: number;
  /** Cooldown after a network failure. Default 15_000. */
  networkCooldownMs?: number;
  /** When every entry is cooling down, the one that recovers first is probed at most this often. Default 30_000. */
  probeIntervalMs?: number;
  /** Clock in ms (tests). Default Date.now. */
  now?: () => number;
}

interface EntryState {
  failures: number;
  cooldownUntil: number;
  lastProbe: number;
  lastError?: Extract<StreamEvent, { type: "error" }>;
}

export function createFallbackLlmClient(entries: readonly FallbackEntry[], opts: FallbackOptions = {}): LlmClient {
  const cooldownMs = opts.cooldownMs ?? 60_000;
  const threshold = opts.failureThreshold ?? 3;
  const now = opts.now ?? Date.now;
  const networkCooldownMs = opts.networkCooldownMs ?? 15_000;
  const probeMs = opts.probeIntervalMs ?? 30_000;
  const states: EntryState[] = entries.map(() => ({ failures: 0, cooldownUntil: 0, lastProbe: Number.NEGATIVE_INFINITY }));

  // Cooldown per reason: a rate limit or overload cools the entry at once, for as long as the provider
  // asked (`retry-after`) or the default; a network failure for a short while; anything else only
  // after `failureThreshold` consecutive failures.
  const recordFailure = (state: EntryState, ev?: StreamEvent): void => {
    const kind = ev?.type === "error" ? ev.kind : undefined;
    if (kind === "rate_limit" || kind === "overloaded") {
      const asked = ev?.type === "error" ? ev.retryAfterMs : undefined;
      state.cooldownUntil = now() + (asked !== undefined ? asked : cooldownMs);
      state.failures = 0;
      return;
    }
    if (kind === "network") {
      state.cooldownUntil = now() + networkCooldownMs;
      state.failures = 0;
      return;
    }
    state.failures++;
    if (state.failures >= threshold) {
      state.cooldownUntil = now() + cooldownMs;
      state.failures = 0;
    }
  };

  /** Nothing was tried because everything is cooling down: say why, and how long it lasts. */
  const coolingError = (): StreamEvent => {
    const soonest = [...states].sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
    const last = soonest?.lastError;
    if (!soonest || !last) return { type: "error", error: "all providers failed" };
    const wait = Math.max(0, soonest.cooldownUntil - now());
    return { ...last, error: `${last.error} (every provider is cooling down; next attempt in ${formatDuration(wait)})`, retryAfterMs: wait };
  };

  return {
    stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const gen = async function* (): AsyncGenerator<StreamEvent> {
        let lastError: string | undefined;
        let lastEvent: StreamEvent | undefined;
        // With everything cooling down, the entry that recovers first is probed first.
        const order = entries.map((_, i) => i);
        if (states.every((s) => s.cooldownUntil > now())) order.sort((a, b) => states[a]!.cooldownUntil - states[b]!.cooldownUntil);
        for (const i of order) {
          if (signal.aborted) return;
          const entry = entries[i]!;
          const state = states[i]!;
          // Skip cooling entries while any other entry is available; if all are cooling, try anyway.
          const anyAvailable = states.some((s) => s.cooldownUntil <= now());
          if (state.cooldownUntil > now()) {
            if (anyAvailable) continue;
            // Everything is cooling: probe each entry at most once per `probeMs`.
            if (now() - state.lastProbe < probeMs) continue;
          }
          state.lastProbe = now();
          const attemptRequest: LlmRequest = entry.model !== undefined ? { ...request, model: entry.model } : request;
          let started = false;
          let sawDone = false;
          let preContentError: string | undefined;
          let preContentEvent: StreamEvent | undefined;
          try {
            for await (const ev of entry.client.stream(attemptRequest, signal)) {
              if (ev.type === "error") {
                if (!started) {
                  preContentError = ev.error;
                  preContentEvent = ev;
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
            const message = errorMessage(err);
            if (started) {
              yield { type: "error", error: message };
              return;
            }
            preContentError = message;
          }
          // A cancel says nothing about the provider: no failure, no cooldown.
          if (sawDone || started || signal.aborted) return;
          const failure = preContentError ?? "the provider stream ended without a response";
          lastError = failure;
          lastEvent = preContentEvent;
          // Context overflow is never a reason to switch provider (another one would overflow too, or
          // silently truncate): it ends the chain, with its structured `kind` intact for the loop.
          const overflow = preContentEvent?.type === "error" && preContentEvent.kind === "context_overflow";
          if (preContentError !== undefined && (overflow || classifyLlmError(preContentEvent?.type === "error" ? preContentEvent : { error: preContentError }) === "fatal")) {
            yield preContentEvent ?? { type: "error", error: preContentError };
            return;
          }
          state.lastError = preContentEvent?.type === "error" ? preContentEvent : { type: "error", error: failure };
          recordFailure(state, preContentEvent);
        }
        if (!signal.aborted) {
          // Keep the last error's structure (kind/status/retry-after) so the loop can still act on it.
          if (lastEvent?.type === "error") yield lastEvent;
          else yield lastError !== undefined ? { type: "error", error: lastError } : coolingError();
        }
      };
      return gen();
    },
  };
}
