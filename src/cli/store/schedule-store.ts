// Persistent state for `karsa schedule tick` (F2-16): lockfile, last-run timestamps, daily cap.

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { scheduleStatePath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { isPidAlive } from "../../shared/process-tree";

export interface ScheduleState {
  lastRun: Record<string, number>;
  dayKey: string;
  runsToday: number;
}

function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function readScheduleState(home: string, nowMs = Date.now()): ScheduleState {
  const path = scheduleStatePath(home);
  const today = dayKeyOf(nowMs);
  if (!existsSync(path)) return { lastRun: {}, dayKey: today, runsToday: 0 };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ScheduleState>;
    const lastRun: Record<string, number> = {};
    if (raw.lastRun && typeof raw.lastRun === "object") {
      for (const [k, v] of Object.entries(raw.lastRun)) {
        if (typeof v === "number" && Number.isFinite(v)) lastRun[k] = v;
      }
    }
    const runsToday = raw.dayKey === today && typeof raw.runsToday === "number" ? raw.runsToday : 0;
    return { lastRun, dayKey: today, runsToday };
  } catch {
    return { lastRun: {}, dayKey: today, runsToday: 0 };
  }
}

export function writeScheduleState(home: string, state: ScheduleState): void {
  atomicWriteFileSync(scheduleStatePath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, forceMode: true, dirMode: 0o700 });
}

export function acquireScheduleLock(home: string): (() => void) | undefined {
  const lockPath = `${scheduleStatePath(home)}.lock`;
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    if (existsSync(lockPath)) {
      const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
      if (pid > 0 && isPidAlive(pid)) return undefined;
      unlinkSync(lockPath);
    }
    writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
    return () => {
      try { unlinkSync(lockPath); } catch {}
    };
  } catch {
    return undefined;
  }
}
