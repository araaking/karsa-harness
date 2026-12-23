// Disk housekeeping of a session (F1-18): old stored sessions are removed when one opens, and its
// spill files are capped while it runs, not only when it closes.

import type { Config } from "../../config";
import { DEFAULT_SESSIONS } from "../../config";
import { errorMessage } from "../deps";
import { pruneSessions, pruneSpillOutputs } from "../store/session-retention";

const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;

export interface RetentionInputs {
  config: Pick<Config, "sessions">;
  home: string;
  /** The session being opened; never removed. */
  dir: string;
  now: () => number;
  onWarning: (message: string) => void;
}

/** `[sessions] retention_days` (0, the default: off). Active and locked sessions are always kept. */
export function applySessionRetention(i: RetentionInputs): void {
  const days = i.config.sessions?.retentionDays ?? DEFAULT_SESSIONS.retentionDays;
  if (days <= 0) return;
  try {
    const r = pruneSessions({ home: i.home, olderThanMs: days * DAY_MS, nowMs: i.now(), keep: i.dir });
    if (r.removed > 0) {
      i.onWarning(
        `removed ${r.removed} session(s) older than ${days} days (${(r.bytes / MIB).toFixed(1)} MiB), as [sessions] retention_days says.`,
      );
    }
  } catch (e) {
    i.onWarning(`old sessions could not be removed: ${errorMessage(e)}`);
  }
}

/** Keeps `<session>/outputs/` under `[sessions] max_spill_mb`; call after each tool and on close. */
export function createSpillCap(config: Pick<Config, "sessions">, outputsDir: string): () => void {
  const maxBytes = (config.sessions?.maxSpillMb ?? DEFAULT_SESSIONS.maxSpillMb) * MIB;
  return () => void pruneSpillOutputs(outputsDir, maxBytes);
}
