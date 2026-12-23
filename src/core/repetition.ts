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

/** A line being read, kept as a fingerprint of ALL of it: long rows that only share a start differ. */
interface Line {
  a: number;
  b: number;
  length: number;
  blank: boolean;
}

const newLine = (): Line => ({ a: 0x811c9dc5, b: 0xdeadbeef, length: 0, blank: true });

function addChar(line: Line, ch: string): void {
  const c = ch.charCodeAt(0);
  line.a = Math.imul(line.a ^ c, 0x01000193) >>> 0;
  line.b = Math.imul(line.b ^ (c + line.length), 0x85ebca6b) >>> 0;
  line.length++;
  if (line.blank && ch.trim() !== "") line.blank = false;
}

/** Blank lines are marked: a unit of nothing but blank lines is formatting, not a loop. */
const lineKey = (line: Line): string => `${line.blank ? "_" : "x"}${line.length}:${line.a}:${line.b}`;

function hasExactLineCycle(lines: readonly string[]): boolean {
  const n = lines.length;
  for (let period = 1; period <= MAX_PERIOD_LINES; period++) {
    const needed = period * MIN_REPEATS;
    if (n < needed) continue;
    if (!lines.slice(n - period).some((key) => key.startsWith("x"))) continue;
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
 * thinking, or tool-argument streams. Tool arguments arrive as JSON, where a line break inside a
 * string is the escape `\n`: it ends a line too. Blank lines alone and non-exact similarities do
 * not trigger.
 */
export function createRepetitionDetector(): RepetitionDetector {
  const fresh = () => ({ line: newLine(), lines: [] as string[], escaped: false });
  let buffers: Record<StreamDeltaKind, ReturnType<typeof fresh>> = { text: fresh(), thinking: fresh(), args: fresh() };

  return {
    push(kind, delta) {
      const state = buffers[kind];
      let ended = false;
      const endLine = (): void => {
        state.lines.push(lineKey(state.line));
        state.line = newLine();
        ended = true;
      };
      for (let i = 0; i < delta.length; i++) {
        const ch = delta[i]!;
        if (state.escaped) {
          state.escaped = false;
          if (ch === "n") endLine();
          else {
            addChar(state.line, "\\");
            addChar(state.line, ch);
          }
        } else if (kind === "args" && ch === "\\") state.escaped = true;
        else if (ch === "\n") endLine();
        else addChar(state.line, ch);
      }
      if (!ended) return undefined;
      if (state.lines.length > MAX_LINE_TAIL) state.lines.splice(0, state.lines.length - MAX_LINE_TAIL);
      return hasExactLineCycle(state.lines) ? "repeat" : undefined;
    },
    reset() {
      buffers = { text: fresh(), thinking: fresh(), args: fresh() };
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
/** More open-ended quantifiers than this make even a plain pattern too slow on a full window. */
const MAX_UNBOUNDED_QUANTIFIERS = 3;

interface Quantifier {
  length: number;
  /** It can match its item twice or more. */
  repeats: boolean;
  unbounded: boolean;
  /** It can match different lengths, so the engine has choices to backtrack over. */
  varies: boolean;
}

function quantifierAt(source: string, at: number): Quantifier | undefined {
  const ch = source[at];
  if (ch === "*" || ch === "+") return { length: 1, repeats: true, unbounded: true, varies: true };
  if (ch === "?") return { length: 1, repeats: false, unbounded: false, varies: true };
  if (ch !== "{") return undefined;
  const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at, at + 24));
  if (!m) return undefined;
  const min = Number(m[1]);
  const max = m[2] === undefined ? min : m[3] === "" ? Number.POSITIVE_INFINITY : Number(m[3]);
  return { length: m[0].length, repeats: max >= 2, unbounded: max === Number.POSITIVE_INFINITY, varies: min !== max };
}

/**
 * Why a pattern could backtrack for a very long time: a repeated group that itself holds a quantifier or
 * an alternative (`(a+)+`, `(a|aa)*`), or many open-ended quantifiers. A rule runs on the main thread
 * on every delta, so such a pattern is refused rather than tried. `source` is a valid regex.
 */
function backtrackingRisk(source: string): string | undefined {
  const groups = [false]; // per open group: does it hold something that varies in length?
  let unbounded = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") {
      i++;
    } else if (ch === "[") {
      for (i++; i < source.length && source[i] !== "]"; i++) if (source[i] === "\\") i++;
    } else if (ch === "(") {
      groups.push(false);
      const modifier = /^\?(?::|=|!|<=|<!|<[^>]*>)/.exec(source.slice(i + 1));
      if (modifier) i += modifier[0].length;
    } else if (ch === ")") {
      const varies = groups.pop() ?? false;
      if (varies && quantifierAt(source, i + 1)?.repeats) return "a repeated group holds a quantifier or an alternative";
      if (varies) groups[groups.length - 1] = true;
    } else if (ch === "|") {
      groups[groups.length - 1] = true;
    } else {
      const q = quantifierAt(source, i);
      if (!q) continue;
      if (q.unbounded && ++unbounded > MAX_UNBOUNDED_QUANTIFIERS) return "too many open-ended quantifiers";
      if (q.varies) groups[groups.length - 1] = true;
      i += q.length - 1;
      if (source[i + 1] === "?") i++; // the lazy form
    }
  }
  return undefined;
}

/** Compiles valid, length-bounded stream rules; a refused one is reported to `onSkip`. */
export function compileStreamRules(
  specs: readonly StreamRuleSpec[],
  onSkip?: (message: string) => void,
): CompiledStreamRule[] {
  const out: CompiledStreamRule[] = [];
  for (const spec of specs) {
    if (out.length >= MAX_RULE_COUNT) break;
    const skip = (why: string) => onSkip?.(`stream rule ${spec.id} was skipped: ${why}.`);
    if (!spec.pattern || spec.pattern.length > MAX_RULE_PATTERN_LEN) {
      skip(`its pattern must have 1 to ${MAX_RULE_PATTERN_LEN} characters`);
      continue;
    }
    let regex: RegExp;
    try {
      regex = new RegExp(spec.pattern);
    } catch {
      skip("its pattern is not a valid regular expression");
      continue;
    }
    const risk = backtrackingRisk(spec.pattern);
    if (risk !== undefined) {
      skip(`its pattern could freeze the program (${risk})`);
      continue;
    }
    out.push({ id: spec.id, regex, scope: spec.scope, interrupt: spec.interrupt, message: spec.message });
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

/** `fired` holds the ids of the rules that already fired; share one set between the calls of a prompt. */
export function createStreamRuleMatcher(rules: readonly CompiledStreamRule[], fired = new Set<string>()): StreamRuleMatcher {
  const windows: Record<"args" | "text", string> = { args: "", text: "" };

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
