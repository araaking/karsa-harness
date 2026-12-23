// Loop guard v2: notices when the model is going in circles and says so, in escalating steps.
// Pure and stateful per prompt: `observe` is fed every finished tool call (in call order) and
// answers with a verdict the loop applies to that call's result. Nothing here touches the history,
// the log or the clock, so replay is unaffected (verdicts only change what the model reads next).
//
// Detectors (names used in the code below):
//   identical-failure  the same call failing again (warn at 2, strong at 5), reset by a successful mutation
//   tool-failure       one tool failing over and over with changing arguments (warn at 3, stop at 8 in strict)
//   identical-result   a non-mutating call returning the very same result again (large: stub from the
//                      2nd time; small: strong reminder from the 5th, the streak detector covers the rest)
//   identical-streak   the same call N times in a row (remind at 3, strong at 8; the pre-v2 behaviour)
//   cycle              A-B-A-B... with a period of 2 to 4 calls, at least 3 rounds
//   unknown-tool       tool names that do not exist, again and again
//
// `advisory` never stops anything; `strict` turns the strongest level of the loops into a stop.

import type { ToolResult } from "./types";

export type GuardVerdict =
  | { kind: "none" }
  /** Text appended to the call's result. */
  | { kind: "remind"; text: string }
  /** The result is replaced by this text (an identical, large result is not worth the tokens twice). */
  | { kind: "stub"; text: string }
  /** The prompt ends (`strict` mode only). */
  | { kind: "stop"; reason: string };

export interface LoopGuard {
  observe(call: { id?: string; name: string; args: unknown }, result: ToolResult): GuardVerdict;
  /** Halves failure counters across prompt boundaries (never hard-stops on the first call of a new prompt). */
  newPrompt(): void;
  /**
   * Sets how to tell whether the model can still read an earlier result (see `isElided`). The loop sets
   * it for every prompt: a guard that outlives one prompt cannot know it when it is created.
   */
  bindElided(isElided: NonNullable<LoopGuardOptions["isElided"]>): void;
  /** Forgets everything (a steering message from the user, a compaction). */
  reset(): void;
}

export interface LoopGuardOptions {
  mode: "advisory" | "strict";
  /** Tools whose success counts as progress: a successful call resets the failure/identical-result counters. */
  progressTools: ReadonlySet<string>;
  /** Bookkeeping tools: never observed, and they do not break a chain of repeats. */
  exempt: ReadonlySet<string>;
  /** Whether the result of an earlier call is trimmed or cleared in what the model is sent. */
  isElided?: (toolCallId: string) => boolean;
}

/** Tools that change things, so a success means the situation moved on. */
export const DEFAULT_PROGRESS_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "bash"]);
/** Tools whose repetition is bookkeeping, not a loop. */
export const DEFAULT_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["todo", "subagent_status"]);

/** Results at least this long are replaced by a stub when they repeat exactly. */
export const STUB_MIN_CHARS = 512;

const IDENTICAL_FAILURE_WARN = 2;
const IDENTICAL_FAILURE_STRONG = 5;
const TOOL_FAILURE_WARN = 3;
const TOOL_FAILURE_STOP = 8;
const IDENTICAL_RESULT_WARN = 2;
const IDENTICAL_RESULT_STRONG = 5;
const STREAK_REMIND = 3;
const STREAK_STRONG = 8;
const STREAK_STOP = 12;
const CYCLE_MIN_ROUNDS = 3;
const CYCLE_STRONG_ROUNDS = 5;
const CYCLE_STOP_ROUNDS = 6;
const CYCLE_MAX_PERIOD = 4;
const UNKNOWN_WARN = 3;
const UNKNOWN_STOP = 8;
const HISTORY_CAP = 40;

/** Marker `details` of the loop's own "Unknown tool" result, so the guard can count them. */
export const UNKNOWN_TOOL_DETAILS = { unknownTool: true } as const;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/** FNV-1a over UTF-16 code units, two lanes, plus the length: a cheap fingerprint without node:crypto. */
function fingerprint(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0xdeadbeef;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16)}${b.toString(16)}:${text.length}`;
}

/** Digits (ids, timestamps, line numbers, counts) make two equal situations look different. */
function normalizeDigits(text: string): string {
  return text.replace(/\d+/g, "#");
}

/** Arguments that say which file or which page is meant: two values are two different attempts. */
const PLACE_ARGS: ReadonlySet<string> = new Set(["path", "offset", "limit", "page", "cursor"]);

/** A piece of a command or other string that names a file: it has a letter, and a separator or an extension. */
function looksLikePath(token: string): boolean {
  return /[A-Za-z]/.test(token) && /[\\/]|\.[A-Za-z]\w{0,7}$/.test(token);
}

/** The arguments without their volatile digits; `v1/a.ts` and `v2/a.ts` stay different. */
function normalizeArgs(value: unknown, key = ""): unknown {
  if (PLACE_ARGS.has(key)) return value;
  if (typeof value === "number") return "#";
  if (typeof value === "string") {
    return value.replace(/[^\s"'`()[\]{}<>,;|&=?#:]+/g, (t) => (looksLikePath(t) ? t : normalizeDigits(t)));
  }
  if (Array.isArray(value)) return value.map((v) => normalizeArgs(v));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeArgs(v, k)]));
}

function resultText(result: ToolResult): string {
  let out = "";
  for (const c of result.content) {
    if (c.type === "text") out += (out === "" ? "" : "\n") + c.text;
    else if (c.type === "image") out += `${out === "" ? "" : "\n"}[image ${c.mediaType} ${c.data.length}]`;
  }
  return out;
}

/** A short, single-line rendering of the arguments for messages. */
function briefArgs(args: unknown): string {
  const s = stableStringify(args);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

interface Entry {
  name: string;
  key: string; // name + exact args
  resultHash: string;
}

interface Candidate {
  severity: number;
  verdict: GuardVerdict;
}

export function createLoopGuard(opts: LoopGuardOptions): LoopGuard {
  const strict = opts.mode === "strict";
  let isElided = opts.isElided;
  let history: Entry[] = [];
  let streakKey = "";
  let streak = 0;
  let identicalFailures = new Map<string, number>();
  let toolFailures = new Map<string, number>();
  let resultSeen = new Map<string, { hash: string; count: number; id: string | undefined }>();
  let unknownStreak = 0;
  let callsThisPrompt = 0;

  const reset = (): void => {
    history = [];
    streakKey = "";
    streak = 0;
    identicalFailures = new Map();
    toolFailures = new Map();
    resultSeen = new Map();
    unknownStreak = 0;
    callsThisPrompt = 0;
  };

  const newPrompt = (): void => {
    callsThisPrompt = 0;
    history = [];
    streakKey = "";
    streak = Math.floor(streak / 2);
    unknownStreak = Math.floor(unknownStreak / 2);
    const halvedFailures = new Map<string, number>();
    for (const [k, v] of identicalFailures) {
      const next = Math.floor(v / 2);
      if (next > 0) halvedFailures.set(k, next);
    }
    identicalFailures = halvedFailures;
    const halvedTool = new Map<string, number>();
    for (const [k, v] of toolFailures) {
      const next = Math.floor(v / 2);
      if (next > 0) halvedTool.set(k, next);
    }
    toolFailures = halvedTool;
    resultSeen = new Map();
  };

  const progressReset = (): void => {
    identicalFailures = new Map();
    toolFailures = new Map();
    resultSeen = new Map();
  };

  /** Cycle of `period` calls repeated at least CYCLE_MIN_ROUNDS times at the end of the history. */
  const detectCycle = (): { period: number; rounds: number; sameResults: boolean } | undefined => {
    const n = history.length;
    let best: { period: number; rounds: number; sameResults: boolean } | undefined;
    for (let p = 2; p <= CYCLE_MAX_PERIOD; p++) {
      if (n < p * CYCLE_MIN_ROUNDS) continue;
      let run = 0;
      let sameResults = true;
      for (let i = n - 1; i - p >= 0 && history[i]!.key === history[i - p]!.key; i--) {
        run++;
        if (history[i]!.resultHash !== history[i - p]!.resultHash) sameResults = false;
      }
      const total = run + p;
      if (total % p !== 0 || total < p * CYCLE_MIN_ROUNDS) continue; // fire once per completed round
      const distinct = new Set(history.slice(n - p).map((e) => e.key)).size;
      if (distinct < 2) continue; // a single repeated call is the identical-streak detector's job
      const rounds = total / p;
      if (best === undefined || rounds > best.rounds) best = { period: p, rounds, sameResults };
    }
    return best;
  };

  const observe: LoopGuard["observe"] = (call, result) => {
    if (opts.exempt.has(call.name)) return { kind: "none" };
    callsThisPrompt++;
    const isError = result.isError === true;
    const argsKey = stableStringify(call.args);
    const key = `${call.name}\n${argsKey}`;
    const text = resultText(result);
    const hash = fingerprint(text);
    const unknown =
      typeof result.details === "object" &&
      result.details !== null &&
      (result.details as { unknownTool?: unknown }).unknownTool === true;

    history.push({ name: call.name, key, resultHash: hash });
    if (history.length > HISTORY_CAP) history.shift();

    // identical-streak (pre-v2 behaviour: counted by call, whether it succeeded or not).
    if (streakKey === key) streak++;
    else {
      streakKey = key;
      streak = 1;
    }

    const progressed = !isError && opts.progressTools.has(call.name);
    const cands: Candidate[] = [];

    if (unknown) unknownStreak++;
    else unknownStreak = 0;

    if (progressed) {
      progressReset();
    } else if (isError) {
      const sig = `${call.name}\n${stableStringify(normalizeArgs(call.args))}\n${normalizeDigits(text).slice(0, 200)}`;
      const same = (identicalFailures.get(sig) ?? 0) + 1;
      identicalFailures.set(sig, same);
      const perTool = (toolFailures.get(call.name) ?? 0) + 1;
      toolFailures.set(call.name, perTool);

      if (same >= IDENTICAL_FAILURE_STRONG) {
        cands.push({
          severity: 3,
          verdict: {
            kind: "remind",
            text: `\n[loop-guard: ${call.name} has failed ${same} times with the same error. Do not retry it unchanged: read the error, check the arguments and absolute paths with a small diagnostic call, and if you cannot fix it, tell the user exactly what is blocking you.]`,
          },
        });
      } else if (same >= IDENTICAL_FAILURE_WARN) {
        cands.push({
          severity: 1,
          verdict: {
            kind: "remind",
            text: `\n[loop-guard: ${call.name} failed again with the same error (${same} times). Change something before retrying: the arguments, the path (use an absolute one) or the approach.]`,
          },
        });
      }
      if (perTool >= TOOL_FAILURE_STOP && strict) {
        cands.push({
          severity: 10,
          verdict: {
            kind: "stop",
            reason: `${call.name} failed ${perTool} times in a row without any successful change in between`,
          },
        });
      } else if (perTool >= TOOL_FAILURE_WARN) {
        cands.push({
          severity: perTool >= TOOL_FAILURE_STOP ? 3 : 2,
          verdict: {
            kind: "remind",
            text: `\n[loop-guard: ${call.name} has failed ${perTool} times in a row (even with different arguments). Stop varying the call blindly: diagnose first (a small read-only check), then fix the cause, or report the blocker to the user.]`,
          },
        });
      }
    } else {
      // Any success of this tool ends its failure streak.
      toolFailures.delete(call.name);
    }
    if (!isError && !progressed) {
      // identical-result: the same read call, the same answer, nothing changed in between.
      const seen = resultSeen.get(key);
      // "Use the earlier one" is only honest while the model can still read the earlier one.
      const gone = text.length >= STUB_MIN_CHARS && seen?.id !== undefined && isElided?.(seen.id) === true;
      if (seen !== undefined && seen.hash === hash && !gone) {
        seen.count++;
        if (text.length >= STUB_MIN_CHARS && seen.count >= IDENTICAL_RESULT_WARN) {
          cands.push({
            severity: 4,
            verdict: {
              kind: "stub",
              text: `[loop-guard: ${call.name}(${briefArgs(call.args)}) returned exactly the same ${text.length} characters as your previous identical call, and nothing was changed since. The result is not repeated: use the earlier one, or change the arguments or the approach.]`,
            },
          });
        } else if (seen.count >= IDENTICAL_RESULT_STRONG) {
          cands.push({
            severity: 3,
            verdict: {
              kind: "remind",
              text: `\n[loop-guard: ${call.name} has returned the same result ${seen.count} times with no change in between. Re-reading will not help: act on what you have, or try a different source.]`,
            },
          });
        }
      } else {
        resultSeen.set(key, { hash, count: 1, id: call.id });
      }
    }

    // identical-streak: unchanged wording from before v2 (the existing tests pin it).
    if (streak >= STREAK_STOP && strict) {
      cands.push({
        severity: 10,
        verdict: { kind: "stop", reason: `${call.name} was called with identical arguments ${streak} times in a row` },
      });
    } else if (streak >= STREAK_STRONG) {
      cands.push({
        severity: 3,
        verdict: {
          kind: "remind",
          text: `\n[loop-guard: you have now called ${call.name} with identical arguments ${streak} times in a row. This looks like a loop: stop repeating it, change your approach based on the error, or tell the user what is blocking you.]`,
        },
      });
    } else if (streak >= STREAK_REMIND) {
      cands.push({
        severity: 2,
        verdict: {
          kind: "remind",
          text: `\n[loop-guard: ${call.name} has been called with identical arguments ${streak} times in a row. If nothing changed since the last call, a different approach will work better.]`,
        },
      });
    }

    const cycle = detectCycle();
    if (cycle !== undefined) {
      const names = [...new Set(history.slice(-cycle.period).map((e) => e.name))].join(", ");
      if (strict && cycle.rounds >= CYCLE_STOP_ROUNDS && cycle.sameResults) {
        cands.push({
          severity: 10,
          verdict: { kind: "stop", reason: `a cycle of ${cycle.period} calls (${names}) repeated ${cycle.rounds} times with the same results` },
        });
      } else {
        cands.push({
          severity: cycle.rounds >= CYCLE_STRONG_ROUNDS ? 3 : 2,
          verdict: {
            kind: "remind",
            text: `\n[loop-guard: the last ${cycle.period * cycle.rounds} calls repeat the same ${cycle.period} calls (${names}) ${cycle.rounds} times over. You are going in circles: step back, state what you expect to change, and try something different or ask the user.]`,
          },
        });
      }
    }

    if (unknown) {
      if (strict && unknownStreak >= UNKNOWN_STOP) {
        cands.push({ severity: 10, verdict: { kind: "stop", reason: `${unknownStreak} calls in a row named tools that do not exist` } });
      } else if (unknownStreak >= UNKNOWN_WARN) {
        cands.push({
          severity: 2,
          verdict: {
            kind: "remind",
            text: `\n[loop-guard: ${unknownStreak} calls in a row used a tool name that does not exist. Use only the tools you were given, with their exact names.]`,
          },
        });
      }
    }

    let best: Candidate | undefined;
    for (const c of cands) if (best === undefined || c.severity > best.severity) best = c;
    if (best === undefined) return { kind: "none" };
    // Advisory mode — and the very first call of a new prompt — never hard-stops.
    if (best.verdict.kind === "stop" && (!strict || callsThisPrompt <= 1)) {
      return {
        kind: "remind",
        text: `\n[loop-guard: ${best.verdict.reason}. This looks like a loop: stop repeating it, or tell the user what is blocking you.]`,
      };
    }
    return best.verdict;
  };

  return { observe, newPrompt, reset, bindElided: (fn) => void (isElided = fn) };
}
