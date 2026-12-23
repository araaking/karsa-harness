// Degenerate-repetition stream detector (F1-06) and stream rules / TTSR-lite matcher (F2-15).
// Pure, bounded-memory detectors over streaming deltas.

export type StreamDeltaKind = "text" | "thinking" | "args";

export interface RepetitionDetector {
  push(kind: StreamDeltaKind, delta: string): "repeat" | undefined;
  reset(): void;
}

const MAX_PERIOD_LINES = 8;
const MIN_REPEATS = 16;
const MAX_LINE_TAIL = MAX_PERIOD_LINES * (MIN_REPEATS + 2);
const MAX_LINE_LENGTH = 512;

function hasExactLineCycle(lines: readonly string[]): boolean {
  const n = lines.length;
  for (let period = 1; period <= MAX_PERIOD_LINES; period++) {
    const needed = period * MIN_REPEATS;
    if (n < needed) continue;
    // Skip blank-only units so formatting whitespace never triggers a false alarm.
    let hasContent = false;
    for (let k = 0; k < period; k++) {
      if (lines[n - 1 - k]!.trim() !== "") {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) continue;
    let ok = true;
    for (let i = 0; i < needed; i++) {
      if (lines[n - 1 - i] !== lines[n - 1 - (i % period)]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Detects exact repeating line cycles (period 1..8 lines repeated >= 16 times) across text,
 * thinking, or tool-argument streams. Blank lines alone and non-exact similarities do not trigger.
 */
export function createRepetitionDetector(): RepetitionDetector {
  const buffers: Record<StreamDeltaKind, { partial: string; lines: string[] }> = {
    text: { partial: "", lines: [] },
    thinking: { partial: "", lines: [] },
    args: { partial: "", lines: [] },
  };

  return {
    push(kind, delta) {
      if (delta === "") return undefined;
      const state = buffers[kind];
      const combined = state.partial + delta;
      const parts = combined.split("\n");
      state.partial = parts.pop() ?? "";
      if (state.partial.length > MAX_LINE_LENGTH) {
        state.partial = state.partial.slice(-MAX_LINE_LENGTH);
      }
      if (parts.length === 0) return undefined;
      for (const line of parts) {
        const kept = line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) : line;
        state.lines.push(kept);
      }
      if (state.lines.length > MAX_LINE_TAIL) {
        state.lines.splice(0, state.lines.length - MAX_LINE_TAIL);
      }
      return hasExactLineCycle(state.lines) ? "repeat" : undefined;
    },
    reset() {
      for (const kind of ["text", "thinking", "args"] as const) {
        buffers[kind].partial = "";
        buffers[kind].lines = [];
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Stream rules (F2-15 / TTSR-lite): match trusted project rules across streaming deltas.
// ---------------------------------------------------------------------------------------------

export interface StreamRuleSpec {
  id: string;
  /** Regex pattern source (capped in length to curb pathological inputs). */
  pattern: string;
  scope: "args" | "text";
  interrupt: boolean;
  /** Message injected when the rule fires. */
  message: string;
}

export interface CompiledStreamRule {
  id: string;
  regex: RegExp;
  scope: "args" | "text";
  interrupt: boolean;
  message: string;
}

const MAX_RULE_PATTERN_LEN = 200;
const MAX_RULE_COUNT = 32;
const STREAM_WINDOW_CHARS = 4096;

/** Compiles valid, length-bounded stream rules; skips malformed or overly long patterns. */
export function compileStreamRules(specs: readonly StreamRuleSpec[]): CompiledStreamRule[] {
  const out: CompiledStreamRule[] = [];
  for (const spec of specs) {
    if (out.length >= MAX_RULE_COUNT) break;
    if (!spec.pattern || spec.pattern.length > MAX_RULE_PATTERN_LEN) continue;
    // Reject obvious nested quantifiers before compiling to prevent catastrophic backtracking.
    if (/\([^)]*[+*][^)]*\)[+*{]/.test(spec.pattern)) continue;
    try {
      out.push({
        id: spec.id,
        regex: new RegExp(spec.pattern),
        scope: spec.scope,
        interrupt: spec.interrupt,
        message: spec.message,
      });
    } catch {
      // Invalid regex: ignore rule safely.
    }
  }
  return out;
}

export interface StreamRuleHit {
  id: string;
  interrupt: boolean;
  message: string;
}

export interface StreamRuleMatcher {
  /** Feeds a delta; returns newly triggered rules (each rule fires at most once per prompt). */
  push(kind: "args" | "text", delta: string): StreamRuleHit[];
  reset(): void;
}

export function createStreamRuleMatcher(rules: readonly CompiledStreamRule[]): StreamRuleMatcher {
  const windows: Record<"args" | "text", string> = { args: "", text: "" };
  const fired = new Set<string>();

  return {
    push(kind, delta) {
      if (rules.length === 0 || delta === "") return [];
      const next = windows[kind] + delta;
      windows[kind] = next.length > STREAM_WINDOW_CHARS ? next.slice(-STREAM_WINDOW_CHARS) : next;
      const hits: StreamRuleHit[] = [];
      for (const rule of rules) {
        if (rule.scope !== kind || fired.has(rule.id)) continue;
        rule.regex.lastIndex = 0;
        if (rule.regex.test(windows[kind])) {
          fired.add(rule.id);
          hits.push({ id: rule.id, interrupt: rule.interrupt, message: rule.message });
        }
      }
      return hits;
    },
    reset() {
      windows.args = "";
      windows.text = "";
    },
  };
}
