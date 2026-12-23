// Which one-time engine notices were shown (`<home>/engine-notices.json`), per engine kind and notice version.

import { readFileSync } from "node:fs";
import { engineNoticesPath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { isRecord } from "../../shared/is-record";

function read(home: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(engineNoticesPath(home), "utf8")) as unknown;
    return isRecord(raw) ? raw : {};
  } catch {
    return {}; // missing or damaged: the notice is shown again
  }
}

/** True the first time for this kind and version, and records that it was shown. */
export function claimEngineNotice(home: string, kind: string, version: number, nowMs: number): boolean {
  const seen = read(home);
  const entry = seen[kind];
  if (isRecord(entry) && entry.version === version) return false;
  seen[kind] = { version, shownAt: new Date(nowMs).toISOString() };
  atomicWriteFileSync(engineNoticesPath(home), `${JSON.stringify(seen, null, 2)}\n`, { mode: 0o600, forceMode: true, dirMode: 0o700 });
  return true;
}
