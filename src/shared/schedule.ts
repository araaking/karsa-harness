// Minimal schedule matcher for `karsa schedule tick`: supports `at:<iso>`, `every:<Ns|Nm|Nh|Nd>`,
// and standard 5-field cron expressions (`min hour dom month dow`), plus optional active-hours window.

export interface ActiveHours {
  /** Inclusive start hour (0..23). */
  startHour: number;
  /** Exclusive end hour (0..24). If start > end, wraps across midnight. */
  endHour: number;
}

/** `"8-22"` (local hours, end exclusive; `"22-6"` wraps over midnight). */
export function parseActiveHours(spec: string): ActiveHours | undefined {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec);
  if (!m) return undefined;
  const startHour = Number(m[1]);
  const endHour = Number(m[2]);
  return startHour <= 23 && endHour <= 24 ? { startHour, endHour } : undefined;
}

export const formatActiveHours = (w: ActiveHours): string => `${w.startHour}-${w.endHour}`;

export function isWithinActiveHours(ms: number, window?: ActiveHours): boolean {
  if (!window) return true;
  const hour = new Date(ms).getHours();
  if (window.startHour === window.endHour) return true;
  if (window.startHour < window.endHour) return hour >= window.startHour && hour < window.endHour;
  return hour >= window.startHour || hour < window.endHour;
}

function parseField(field: string, min: number, max: number): Set<number> | undefined {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return undefined;
    const [rangePart, stepPart] = trimmed.split("/");
    if (rangePart === undefined) return undefined;
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) return undefined;
    let lo = min;
    let hi = max;
    if (rangePart === "*") {
      // full range
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      lo = Number(a);
      hi = Number(b);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) return undefined;
    } else {
      const v = Number(rangePart);
      if (!Number.isInteger(v) || v < min || v > max) return undefined;
      lo = v;
      hi = stepPart !== undefined ? max : v;
    }
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out.size > 0 ? out : undefined;
}

export function parseIntervalMs(spec: string): number | undefined {
  const m = /^(\d+)\s*([smhd])$/i.exec(spec.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = m[2]!.toLowerCase();
  const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return n * mult;
}

export function matchesCron(expr: string, ms: number): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const mins = parseField(fields[0]!, 0, 59);
  const hours = parseField(fields[1]!, 0, 23);
  const doms = parseField(fields[2]!, 1, 31);
  const months = parseField(fields[3]!, 1, 12);
  const dows = parseField(fields[4]!, 0, 7);
  if (!mins || !hours || !doms || !months || !dows) return false;
  const d = new Date(ms);
  const dow = d.getDay();
  const dowMatch = dows.has(dow) || (dow === 0 && dows.has(7));
  return (
    mins.has(d.getMinutes()) &&
    hours.has(d.getHours()) &&
    doms.has(d.getDate()) &&
    months.has(d.getMonth() + 1) &&
    dowMatch
  );
}

export interface ScheduleSpec {
  id: string;
  /** `at:<ISO>`, `every:<Ns|Nm|Nh|Nd>`, or 5-field cron expression. */
  when: string;
  prompt: string;
  activeHours?: ActiveHours;
}

/**
 * Checks whether a job is due at `nowMs` given its last run timestamp (`lastRunMs`).
 * Returns `true` for missed `every:` / `at:` runs (coalescing multiple missed ticks into one run)
 * and matching cron minutes not yet run in that minute.
 */
export function isScheduleDue(spec: ScheduleSpec, nowMs: number, lastRunMs?: number): boolean {
  if (!isWithinActiveHours(nowMs, spec.activeHours)) return false;
  const when = spec.when.trim();
  if (when.startsWith("at:")) {
    const target = Date.parse(when.slice(3).trim());
    if (Number.isNaN(target)) return false;
    if (lastRunMs !== undefined && lastRunMs >= target) return false;
    return nowMs >= target;
  }
  if (when.startsWith("every:")) {
    const interval = parseIntervalMs(when.slice(6).trim());
    if (interval === undefined) return false;
    if (lastRunMs === undefined) return true;
    // Counted in whole minutes (from one minute up): a cron tick a second early is not a missed run.
    if (interval < 60_000) return nowMs - lastRunMs >= interval;
    return Math.floor(nowMs / 60_000) - Math.floor(lastRunMs / 60_000) >= Math.floor(interval / 60_000);
  }
  // 5-field cron: run at most once per minute bucket.
  const minuteBucket = Math.floor(nowMs / 60_000);
  if (lastRunMs !== undefined && Math.floor(lastRunMs / 60_000) >= minuteBucket) return false;
  return matchesCron(when, nowMs);
}
